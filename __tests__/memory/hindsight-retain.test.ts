import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONCLUSION_MODE, retainConclusion, retainVerdict } from "../../src/memory/hindsight-retain";

const TOKEN = "tok-SECRET-1234567890";

function configFile() {
  const dir = mkdtempSync(join(tmpdir(), "hs-cfg-"));
  const path = join(dir, "coding-agent.json");
  writeFileSync(path, JSON.stringify({ serverMode: "self-hosted", apiUrl: "http://hs.test:8891", apiToken: TOKEN }));
  return path;
}

const okResponse = () =>
  new Response(JSON.stringify({ success: true, bank_id: "anima-lena", items_count: 1, async: false, operation_id: null }), {
    status: 200,
  });

describe("retainConclusion", () => {
  test("retains the conclusion once to the named bank in concise mode", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return okResponse();
    }) as unknown as typeof fetch;

    const result = await retainConclusion({
      agent: "lena",
      bank: "anima-lena",
      content: "I keep postponing the migration because the tests are unclear.",
      context: "lucid dream reflection",
      tags: ["lucid-dream"],
      configPath: configFile(),
      fetchFn,
    });

    expect(result.outcome).toBe("ok");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("http://hs.test:8891/v1/default/banks/anima-lena/memories");
    expect(seen[0]!.init.method).toBe("POST");
    expect((seen[0]!.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    const body = JSON.parse(String(seen[0]!.init.body)) as {
      async: boolean;
      mode: string;
      items: Array<{ content: string; context: string; tags?: string[] }>;
    };
    expect(body.async).toBe(false);
    expect(body.mode).toBe(CONCLUSION_MODE);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]!.content).toBe("I keep postponing the migration because the tests are unclear.");
    expect(body.items[0]!.context).toBe("lucid dream reflection");
    expect(body.items[0]!.tags).toEqual(["lucid-dream"]);
  });

  test("an error status is reported, not thrown, and logged without the content", async () => {
    const logs: Array<{ level: string; msg: string; fields: Record<string, unknown> }> = [];
    const result = await retainConclusion({
      agent: "lena",
      bank: "anima-lena",
      content: "private-conclusion-text",
      configPath: configFile(),
      fetchFn: (async () => new Response("nope", { status: 500 })) as unknown as typeof fetch,
      log: (level, msg, fields) => logs.push({ level, msg, fields: fields ?? {} }),
    });

    expect(result.outcome).toBe("error");
    expect(result.reason).toBe("status-500");
    const all = JSON.stringify(logs);
    expect(all).not.toContain("private-conclusion-text");
    expect(all).not.toContain(TOKEN);
    expect(logs.at(-1)!.fields).toMatchObject({ agent: "lena", bank: "anima-lena", outcome: "error", reason: "status-500" });
  });

  test("a thrown request is reported, not thrown, and logged without the content", async () => {
    const logs: Array<{ level: string; msg: string; fields: Record<string, unknown> }> = [];
    const result = await retainConclusion({
      agent: "lena",
      bank: "anima-lena",
      content: "private-conclusion-text",
      configPath: configFile(),
      fetchFn: (async () => {
        throw new Error(`boom ${TOKEN}`);
      }) as unknown as typeof fetch,
      log: (level, msg, fields) => logs.push({ level, msg, fields: fields ?? {} }),
    });

    expect(result.outcome).toBe("error");
    expect(result.reason).toBe("Error");
    const all = JSON.stringify(logs);
    expect(all).not.toContain("private-conclusion-text");
    expect(all).not.toContain(TOKEN);
  });

  test("a stalled service times out instead of holding the caller", async () => {
    const result = await retainConclusion({
      agent: "lena",
      bank: "anima-lena",
      content: "conclusion",
      configPath: configFile(),
      timeoutMs: 50,
      fetchFn: ((_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        })) as unknown as typeof fetch,
    });

    expect(result.outcome).toBe("error");
    expect(result.reason).toBe("timeout");
  });

  test("an unreadable config makes no network call", async () => {
    let called = false;
    const result = await retainConclusion({
      agent: "lena",
      bank: "anima-lena",
      content: "conclusion",
      configPath: join(tmpdir(), "no-such-hindsight-config.json"),
      fetchFn: (async () => {
        called = true;
        return okResponse();
      }) as unknown as typeof fetch,
    });

    expect(result.outcome).toBe("error");
    expect(result.reason).toBe("config-unavailable");
    expect(called).toBe(false);
  });

  test("an empty conclusion is refused without a network call", async () => {
    let called = false;
    const result = await retainConclusion({
      agent: "lena",
      bank: "anima-lena",
      content: "   \n ",
      configPath: configFile(),
      fetchFn: (async () => {
        called = true;
        return okResponse();
      }) as unknown as typeof fetch,
    });

    expect(result.outcome).toBe("error");
    expect(result.reason).toBe("empty-conclusion");
    expect(called).toBe(false);
  });
});

describe("retainVerdict", () => {
  const verdict = {
    agent: "lena",
    verdict: "APPROVE",
    conclusion: "The proposal names one concrete change and its open question is answered.",
    subject: "rfcclub/anima#700",
  };

  test("retains once to the agent's own bank and once to the colony bank", async () => {
    const urls: string[] = [];
    const fetchFn = (async (url: string) => {
      urls.push(url);
      return okResponse();
    }) as unknown as typeof fetch;

    const result = await retainVerdict({
      ...verdict,
      agentBank: "anima-lena",
      colonyBank: "anima-colony",
      configPath: configFile(),
      fetchFn,
    });

    expect(result.agent?.outcome).toBe("ok");
    expect(result.colony?.outcome).toBe("ok");
    expect(urls).toEqual([
      "http://hs.test:8891/v1/default/banks/anima-lena/memories",
      "http://hs.test:8891/v1/default/banks/anima-colony/memories",
    ]);
  });

  test("never retains a verdict into another agent's bank or the repository bank", async () => {
    const urls: string[] = [];
    const fetchFn = (async (url: string) => {
      urls.push(url);
      return okResponse();
    }) as unknown as typeof fetch;

    const result = await retainVerdict({
      ...verdict,
      agentBank: "anima-hana",
      colonyBank: "coding-agent::anima",
      configPath: configFile(),
      fetchFn,
    });

    expect(result.agent).toEqual({ outcome: "error", reason: "not-agent-bank" });
    expect(result.colony).toEqual({ outcome: "error", reason: "repository-bank" });
    expect(urls).toEqual([]);
  });

  test("the colony layer refuses another agent's bank: a collective conclusion goes to the colony bank only", async () => {
    const urls: string[] = [];
    const fetchFn = (async (url: string) => {
      urls.push(url);
      return okResponse();
    }) as unknown as typeof fetch;

    const result = await retainVerdict({ ...verdict, colonyBank: "anima-hana", configPath: configFile(), fetchFn });

    expect(result.colony).toEqual({ outcome: "error", reason: "not-colony-bank" });
    expect(urls).toEqual([]);
  });

  test("a missing bank makes no call for that layer, and the other layer still runs", async () => {
    const urls: string[] = [];
    const fetchFn = (async (url: string) => {
      urls.push(url);
      return okResponse();
    }) as unknown as typeof fetch;

    const result = await retainVerdict({ ...verdict, colonyBank: "anima-colony", configPath: configFile(), fetchFn });

    expect(result.agent).toBeUndefined();
    expect(result.colony?.outcome).toBe("ok");
    expect(urls).toEqual(["http://hs.test:8891/v1/default/banks/anima-colony/memories"]);
  });

  test("a failure in one layer does not stop the other and never logs the conclusion", async () => {
    const logs: Array<{ fields: Record<string, unknown> }> = [];
    const result = await retainVerdict({
      ...verdict,
      agentBank: "anima-lena",
      colonyBank: "anima-colony",
      configPath: configFile(),
      fetchFn: (async (url: string) =>
        url.includes("anima-lena") ? new Response("nope", { status: 500 }) : okResponse()) as unknown as typeof fetch,
      log: (_level, _msg, fields) => logs.push({ fields: fields ?? {} }),
    });

    expect(result.agent).toEqual({ outcome: "error", reason: "status-500" });
    expect(result.colony?.outcome).toBe("ok");
    expect(JSON.stringify(logs)).not.toContain("one concrete change");
  });
});
