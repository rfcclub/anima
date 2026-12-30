import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TurnRunner, type TurnContext, type TurnEvent } from "../../src/agents/turn-runner";
import { ProviderError, type ProviderChunk, type ProviderResponse, type ProviderToolCall } from "../../src/providers/interface";
import { isTransientProviderFailure, retryTransientProviderQuery } from "../../src/providers/transient-retry";

const http = (status: number) => new ProviderError("SERVER_ERROR", "fixture", `status ${status} internal server error`, status);
const response = (text: string, calls?: ProviderToolCall[]): ProviderResponse =>
  ({ message: { role: "assistant", content: text }, ...(calls ? { tool_calls: calls } : {}) });

describe("isTransientProviderFailure (#1324)", () => {
  test("only a typed 500, 502, 503 or 504 answer is transient", () => {
    for (const status of [500, 502, 503, 504]) expect(isTransientProviderFailure(http(status))).toBe(true);
    expect(isTransientProviderFailure(http(400))).toBe(false);
    expect(isTransientProviderFailure(new ProviderError("SERVER_ERROR", "router", "all providers exhausted"))).toBe(false);
    expect(isTransientProviderFailure(new ProviderError("AUTH_ERROR", "fixture", "bad key", 401))).toBe(false);
    expect(isTransientProviderFailure(new ProviderError("TIMEOUT", "fixture", "aborted"))).toBe(false);
    expect(isTransientProviderFailure(new Error("status 500"))).toBe(false);
  });
});

describe("retryTransientProviderQuery (#1324)", () => {
  test("an injected 500 then success completes once", async () => {
    let calls = 0;
    const out = await retryTransientProviderQuery(async () => {
      calls += 1;
      if (calls === 1) throw http(500);
      return "ok";
    }, { backoffMs: 1 });
    expect(out).toBe("ok");
    expect(calls).toBe(2);
  });

  test("a persistent 500 spends the finite budget and throws the classified failure", async () => {
    let calls = 0;
    const error = await retryTransientProviderQuery(async () => { calls += 1; throw http(500); }, { backoffMs: 1 })
      .catch((e: unknown) => e);
    expect(calls).toBe(3);
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).code).toBe("SERVER_ERROR");
    expect((error as ProviderError).status).toBe(500);
  });

  test("an authentication failure is not retried", async () => {
    let calls = 0;
    await expect(retryTransientProviderQuery(async () => {
      calls += 1;
      throw new ProviderError("AUTH_ERROR", "fixture", "bad key", 401);
    }, { backoffMs: 1 })).rejects.toThrow("bad key");
    expect(calls).toBe(1);
  });

  test("a cancel during the backoff ends the retry with the failure", async () => {
    const controller = new AbortController();
    let calls = 0;
    const pending = retryTransientProviderQuery(async () => { calls += 1; throw http(503); }, {
      backoffMs: 10_000, signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 5);
    await expect(pending).rejects.toThrow("status 503");
    expect(calls).toBe(1);
  });
});

async function fixture(check: (ctx: TurnContext, root: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "anima-provider-retry-"));
  writeFileSync(join(root, "one.txt"), "one");
  const ctx: TurnContext = {
    provider: { name: "fixture", query: async () => response("done") },
    agentName: "retry-fixture", sessionId: "session-fixture", cwd: root, mode: "edit",
    messages: [{ role: "user", content: "start" }],
    tools: [{ name: "read", description: "read fixture", parameters: {} }],
    policy: { allowedTools: ["read"], allowedRoots: [root], readOnlyRoots: [], deniedPatterns: [] },
    limits: { maxIterations: 8 },
    providerRetryBackoffMs: 1,
  };
  try { await check(ctx, root); } finally { rmSync(root, { recursive: true, force: true }); }
}

async function collect(ctx: TurnContext): Promise<TurnEvent[]> {
  const events: TurnEvent[] = [];
  for await (const event of new TurnRunner().run(ctx)) events.push(event);
  return events;
}

describe("TurnRunner provider query retry (#1324)", () => {
  test("a 500 on the first query, then success, completes the turn once", async () => {
    await fixture(async (ctx) => {
      let calls = 0;
      ctx.provider = { name: "fixture", query: async () => { calls += 1; if (calls === 1) throw http(500); return response("finished"); } };
      const events = await collect(ctx);
      expect(calls).toBe(2);
      expect(events.filter((e) => e.type === "done")).toHaveLength(1);
      expect(events.some((e) => e.type === "error")).toBe(false);
    });
  });

  test("a persistent 500 ends the turn with the classified failure after a finite budget", async () => {
    await fixture(async (ctx) => {
      let calls = 0;
      ctx.provider = { name: "fixture", query: async () => { calls += 1; throw http(500); } };
      const events = await collect(ctx);
      expect(calls).toBe(3);
      const failure = events.find((e) => e.type === "error");
      expect(failure).toBeDefined();
      expect(((failure as { error: unknown }).error as ProviderError).code).toBe("SERVER_ERROR");
    });
  });

  test("a completed tool call is never replayed: only the failed model call after it is repeated", async () => {
    await fixture(async (ctx) => {
      let calls = 0;
      ctx.provider = { name: "fixture", query: async () => {
        calls += 1;
        if (calls === 1) return response("", [{ id: "t1", name: "read", arguments: JSON.stringify({ path: "one.txt" }) }]);
        if (calls === 2) throw http(502);
        return response("finished");
      } };
      const events = await collect(ctx);
      expect(calls).toBe(3);
      expect(events.filter((e) => e.type === "tool-result")).toHaveLength(1);
      expect(events.at(-1)?.type).toBe("done");
    });
  });

  test("a streamed query that already emitted a chunk is not retried", async () => {
    await fixture(async (ctx) => {
      let calls = 0;
      ctx.surface = { kind: "stream" };
      ctx.provider = { name: "fixture", query: () => (async function* (): AsyncGenerator<ProviderChunk> {
        calls += 1;
        yield { type: "text", content: "partial" };
        throw http(500);
      })() as never };
      const events = await collect(ctx);
      expect(calls).toBe(1);
      expect(events.some((e) => e.type === "error")).toBe(true);
    });
  });

  test("a streamed query that fails before its first chunk is retried", async () => {
    await fixture(async (ctx) => {
      let calls = 0;
      ctx.surface = { kind: "stream" };
      ctx.provider = { name: "fixture", query: () => (async function* (): AsyncGenerator<ProviderChunk> {
        calls += 1;
        if (calls === 1) throw http(503);
        yield { type: "text", content: "whole" };
      })() as never };
      const events = await collect(ctx);
      expect(calls).toBe(2);
      expect(events.some((e) => e.type === "error")).toBe(false);
    });
  });

  test("a cancelled turn is not retried, and an authentication failure is not retried", async () => {
    await fixture(async (ctx) => {
      const controller = new AbortController();
      ctx.signal = controller.signal;
      let calls = 0;
      ctx.provider = { name: "fixture", query: async () => { calls += 1; controller.abort(); throw http(500); } };
      await collect(ctx);
      expect(calls).toBe(1);
    });
    await fixture(async (ctx) => {
      let calls = 0;
      ctx.provider = { name: "fixture", query: async () => { calls += 1; throw new ProviderError("AUTH_ERROR", "fixture", "bad key", 401); } };
      await collect(ctx);
      expect(calls).toBe(1);
    });
  });
});

describe("provider retry laws (gdp-wired)", () => {
  const check = (file: string) => {
    const run = Bun.spawnSync([join("node_modules", ".bin", "gdp-wired"), "check", "--no-propose", file], {
      cwd: join(import.meta.dir, "..", ".."), stdout: "pipe", stderr: "pipe",
    });
    return { code: run.exitCode, out: run.stdout.toString() + run.stderr.toString() };
  };

  test("the real retry rule proves all five laws", () => {
    const res = check("src/providers/transient-retry-rules.ts");
    expect(res.out).toContain("5 of 5 stated laws proven");
    expect(res.code).toBe(0);
  }, 60_000);

  test("negative control: a retry after emitted output and past the cap is refused", () => {
    const res = check("test/fixtures/gdp/provider-retry-broken.ts");
    expect(res.out).toContain("2 broken");
    expect(res.code).toBe(1);
  }, 60_000);
});
