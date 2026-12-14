import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COLONY_BANK,
  CONCLUSION_MODE,
  agentBankProblem,
  colonyBankProblem,
  retainBankFor,
  retainConclusion,
  retainVerdict,
} from "../../src/memory/hindsight-retain";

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

describe("bank ownership", () => {
  test("an agent owns exactly anima-<agent> and nothing that merely starts with it", () => {
    expect(agentBankProblem("jade", "anima-jade")).toBeUndefined();
    // A hyphenated name is another identity's bank, not a pilot suffix of this one.
    expect(agentBankProblem("jade", "anima-jade-x")).toBe("not-agent-bank");
    expect(agentBankProblem("jade-x", "anima-jade")).toBe("not-agent-bank");
    expect(agentBankProblem("jade", "anima-jade-pilot")).toBe("not-agent-bank");
    expect(agentBankProblem("jade", "anima-hana")).toBe("not-agent-bank");
  });

  test("the repository bank and the reserved colony bank are never an agent's own", () => {
    expect(agentBankProblem("jade", "coding-agent::anima")).toBe("repository-bank");
    expect(agentBankProblem("jade", COLONY_BANK)).toBe("reserved-colony-bank");
  });

  test("a collective conclusion may only go to the exact colony bank", () => {
    expect(colonyBankProblem(COLONY_BANK)).toBeUndefined();
    expect(colonyBankProblem("anima-colony-pilot")).toBe("not-colony-bank");
    expect(colonyBankProblem("anima-jade")).toBe("not-colony-bank");
    expect(colonyBankProblem("coding-agent::anima")).toBe("repository-bank");
  });
});

describe("outbound consent gate", () => {
  test("hindsightBank alone is recall-only: it never grants a retain", () => {
    expect(retainBankFor("lena", { hindsightBank: "anima-lena" })).toBeUndefined();
  });

  test("hindsightRetain: true with her exact bank opts in", () => {
    expect(retainBankFor("lena", { hindsightBank: "anima-lena", hindsightRetain: true })).toBe("anima-lena");
  });

  test("an opt-in naming another agent's bank, a pilot or the colony bank grants nothing", () => {
    expect(retainBankFor("lena", { hindsightBank: "anima-hana", hindsightRetain: true })).toBeUndefined();
    expect(retainBankFor("lena", { hindsightBank: "anima-lena-pilot", hindsightRetain: true })).toBeUndefined();
    expect(retainBankFor("lena", { hindsightBank: COLONY_BANK, hindsightRetain: true })).toBeUndefined();
  });

  test("an opt-in without a bank, or a bank without the opt-in, grants nothing", () => {
    expect(retainBankFor("lena", { hindsightRetain: true })).toBeUndefined();
    expect(retainBankFor("lena", { hindsightBank: "anima-lena", hindsightRetain: false })).toBeUndefined();
    expect(retainBankFor("lena", undefined)).toBeUndefined();
  });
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

  test("a bank that is not her own is refused before any network call", async () => {
    let called = false;
    const result = await retainConclusion({
      agent: "lena",
      bank: "anima-hana",
      content: "conclusion",
      configPath: configFile(),
      fetchFn: (async () => {
        called = true;
        return okResponse();
      }) as unknown as typeof fetch,
    });

    expect(result).toEqual({ outcome: "error", reason: "not-agent-bank" });
    expect(called).toBe(false);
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
    const logs: Array<{ fields: Record<string, unknown> }> = [];
    const result = await retainConclusion({
      agent: "lena",
      bank: "anima-lena",
      content: "private-conclusion-text",
      configPath: configFile(),
      fetchFn: (async () => {
        throw new Error(`boom ${TOKEN}`);
      }) as unknown as typeof fetch,
      log: (_level, _msg, fields) => logs.push({ fields: fields ?? {} }),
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

  test("a completed retain leaves no deadline timer behind to abort it later", async () => {
    // The reviewer's case: a caller reusing one `fetchFn` across calls. If a successful call left its
    // deadline timer running, it would fire after the call returned and abort the signal it was given.
    const signals: AbortSignal[] = [];
    const fetchFn = (async (_url: string, init: RequestInit) => {
      signals.push(init.signal!);
      return okResponse();
    }) as unknown as typeof fetch;

    for (let i = 0; i < 3; i++) {
      const result = await retainConclusion({
        agent: "lena", bank: "anima-lena", content: `conclusion ${i}`,
        configPath: configFile(), timeoutMs: 20, fetchFn,
      });
      expect(result.outcome).toBe("ok");
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(signals.every((signal) => signal.aborted === false)).toBe(true);
  });

  test("a timeout that fires on a stub ignoring the signal still comes back as timeout", async () => {
    const signals: AbortSignal[] = [];
    const result = await retainConclusion({
      agent: "lena",
      bank: "anima-lena",
      content: "conclusion",
      configPath: configFile(),
      timeoutMs: 20,
      fetchFn: ((_url: string, init: RequestInit) => {
        signals.push(init.signal!);
        return new Promise(() => {}); // never resolves, never rejects
      }) as unknown as typeof fetch,
    });

    expect(result).toEqual({ outcome: "error", reason: "timeout" });
    expect(signals[0]!.aborted).toBe(true);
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

describe("a retain response is only ok with evidence of a stored item", () => {
  const send = (body: string, status = 200) =>
    retainConclusion({
      agent: "lena",
      bank: "anima-lena",
      content: "conclusion",
      configPath: configFile(),
      fetchFn: (async () => new Response(body, { status })) as unknown as typeof fetch,
    });

  test("a counted item is stored", async () => {
    expect(await send(JSON.stringify({ success: true, items_count: 1, async: false }))).toEqual({ outcome: "ok" });
  });

  test("a success: true body without an item count is not confirmed storage", async () => {
    const result = await send(JSON.stringify({ success: true, async: false }));
    expect(result).toEqual({ outcome: "error", reason: "no-item-count" });
  });

  test("a status-only body is not confirmed storage", async () => {
    expect(await send(JSON.stringify({ status: "ok" }))).toEqual({ outcome: "error", reason: "no-item-count" });
  });

  test("an empty body is not confirmed storage", async () => {
    expect(await send("")).toEqual({ outcome: "error", reason: "unreadable-body" });
  });

  test("a counted zero stores nothing", async () => {
    expect(await send(JSON.stringify({ success: true, items_count: 0 }))).toEqual({ outcome: "error", reason: "no-items" });
  });

  test("a 202 or an operation id is queued, not stored", async () => {
    expect(await send(JSON.stringify({ success: true, items_count: 1 }), 202)).toEqual({ outcome: "queued", reason: "not-confirmed" });
    expect(await send(JSON.stringify({ status: "pending", operation_id: "op-1" }))).toEqual({ outcome: "queued", reason: "not-confirmed" });
  });

  test("a failure status is an error even beside a count", async () => {
    expect(await send(JSON.stringify({ status: "failed", items_count: 1 }))).toEqual({ outcome: "error", reason: "status-failed" });
  });
});

describe("retainVerdict", () => {
  const verdict = {
    agent: "lena",
    verdict: "APPROVE",
    conclusion: "The proposal names one concrete change and its open question is answered.",
    subject: "rfcclub/anima#700",
  };

  test("a collective verdict reaches the agent's own bank and the colony bank", async () => {
    const urls: string[] = [];
    const fetchFn = (async (url: string) => {
      urls.push(url);
      return okResponse();
    }) as unknown as typeof fetch;

    const result = await retainVerdict({
      ...verdict,
      agentBank: "anima-lena",
      collective: true,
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

  test("an ordinary private verdict never reaches the colony bank", async () => {
    const urls: string[] = [];
    const fetchFn = (async (url: string) => {
      urls.push(url);
      return okResponse();
    }) as unknown as typeof fetch;

    const result = await retainVerdict({
      ...verdict,
      agentBank: "anima-lena",
      collective: false,
      configPath: configFile(),
      fetchFn,
    });

    expect(result.colony).toBeUndefined();
    expect(urls).toEqual(["http://hs.test:8891/v1/default/banks/anima-lena/memories"]);
  });

  test("never retains a verdict into another agent's bank or the repository bank", async () => {
    const urls: string[] = [];
    const fetchFn = (async (url: string) => {
      urls.push(url);
      return okResponse();
    }) as unknown as typeof fetch;

    const agent = await retainVerdict({ ...verdict, agentBank: "anima-hana", configPath: configFile(), fetchFn });
    expect(agent.agent).toEqual({ outcome: "error", reason: "not-agent-bank" });
    const repo = await retainVerdict({ ...verdict, agentBank: "coding-agent::anima", configPath: configFile(), fetchFn });
    expect(repo.agent).toEqual({ outcome: "error", reason: "repository-bank" });
    expect(urls).toEqual([]);
  });

  test("a failing agent layer does not stop the colony layer and never logs the conclusion", async () => {
    const logs: Array<{ fields: Record<string, unknown> }> = [];
    const result = await retainVerdict({
      ...verdict,
      agentBank: "anima-lena",
      collective: true,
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
