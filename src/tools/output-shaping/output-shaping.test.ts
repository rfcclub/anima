import { describe, expect, test } from "bun:test";
import { zstdCompressSync } from "node:zlib";
import { lexicalScorer, type ToolOutputScorer } from "./scorer";
import { shapeToolOutput } from "./shape";
import { observeToolOutput, type ShadowReport } from "./shadow";
import { assertLoopbackUrl, createSpotlightScorer } from "./spotlight-client";
import { boundedScore, parseSpotlightRequest, SpotlightWireError, validateSpotlightResponse } from "./spotlight-wire";

const enc = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const example = {
  model: "local-rerank",
  state: { task: "Explain test failure", commands: ["mvn test"], said: "", intent: "identify failing assertion" },
  source: "mvn test",
  items: ["INFO started", "AssertionError expected 2 got 3"],
  questions: { line: { probe: "Which line explains the failure?" } },
  thinking: "low",
};

describe("spotlight wire", () => {
  test("parses plain and zstd bodies", () => {
    expect(parseSpotlightRequest(enc(example)).items).toHaveLength(2);
    const packed = zstdCompressSync(enc(example));
    expect(parseSpotlightRequest(new Uint8Array(packed), "zstd").model).toBe("local-rerank");
    expect(parseSpotlightRequest(new Uint8Array(packed)).model).toBe("local-rerank");
  });

  test("bounds decoded zstd size", () => {
    const big = zstdCompressSync(Buffer.alloc(9 * 1024 * 1024, 97));
    expect(() => parseSpotlightRequest(new Uint8Array(big), "zstd")).toThrow(SpotlightWireError);
  });

  test("rejects malformed requests", () => {
    expect(() => parseSpotlightRequest(enc({ ...example, items: [1] }))).toThrow(SpotlightWireError);
    expect(() => parseSpotlightRequest(enc({ ...example, questions: {} }))).toThrow(SpotlightWireError);
    expect(() => parseSpotlightRequest(new TextEncoder().encode("{"))).toThrow(SpotlightWireError);
  });

  test("validates one in-range score per item per question, duplicates included", () => {
    const request = { items: ["a", "a", "b"], questions: { one: { probe: "p" }, two: { probe: "q" } } };
    const ok = { answers: { one: { scores: [0.1, 0.1, 0.9] }, two: { scores: [1, 0, 0.5] } } };
    expect(validateSpotlightResponse(request, ok).answers.two!.scores).toEqual([1, 0, 0.5]);
    expect(() => validateSpotlightResponse(request, { answers: { one: ok.answers.one } })).toThrow(/missing scores/);
    expect(() => validateSpotlightResponse(request, { answers: { ...ok.answers, two: { scores: [1, 0] } } })).toThrow(/count/);
    expect(() => validateSpotlightResponse(request, { answers: { ...ok.answers, two: { scores: [1, 0, 1.5] } } })).toThrow(/invalid/);
    expect(() => validateSpotlightResponse(request, { answers: { ...ok.answers, two: { scores: [1, 0, null] } } })).toThrow(/invalid/);
  });

  test("keeps usage.input_tokens only when it is a finite number", () => {
    const request = { items: ["a"], questions: { one: { probe: "p" } } };
    const answers = { one: { scores: [0.5] } };
    const kept = validateSpotlightResponse(request, { answers, usage: { input_tokens: 42 } });
    expect(kept.usage).toEqual({ input_tokens: 42 });
    expect(typeof kept.usage!.input_tokens).toBe("number");
    expect(JSON.stringify(kept.usage)).not.toContain("redacted");
    for (const bad of ["[redacted]", null, "42", Number.NaN, Number.POSITIVE_INFINITY, {}]) {
      const dropped = validateSpotlightResponse(request, { answers, usage: { input_tokens: bad } });
      expect(dropped.usage).toBeUndefined();
    }
  });

  test("bounded score stays in [0,1]", () => {
    for (const delta of [-1e9, -2, 0, 3, 1e9, Number.NaN]) {
      const s = boundedScore(delta);
      expect(s >= 0 && s <= 1).toBe(true);
    }
  });
});

describe("spotlight client", () => {
  test("refuses non-loopback endpoints", () => {
    expect(() => assertLoopbackUrl("http://example.com")).toThrow();
    expect(() => assertLoopbackUrl("https://127.0.0.1")).toThrow();
    expect(() => createSpotlightScorer({ baseUrl: "http://10.0.0.5:80", model: "m" })).toThrow();
    expect(assertLoopbackUrl("http://127.0.0.1:9000").hostname).toBe("127.0.0.1");
  });

  test("sends only the local secret and returns validated scores", async () => {
    let seen: { auth: string | null; url: string } | undefined;
    const fetchImpl = (async (url: URL, init: RequestInit) => {
      seen = { auth: new Headers(init.headers).get("authorization"), url: String(url) };
      return Response.json({ answers: { line: { scores: [0.1, 0.9] } } });
    }) as unknown as typeof fetch;
    const scorer = createSpotlightScorer({ baseUrl: "http://127.0.0.1:1", model: "m", localSecret: "local-only", fetchImpl });
    expect(await scorer.score({ intent: "i", probe: "p", items: ["a", "b"] })).toEqual([0.1, 0.9]);
    expect(seen).toEqual({ auth: "Bearer local-only", url: "http://127.0.0.1:1/v1/spotlight" });
  });

  test("rejects missing scores and propagates cancellation", async () => {
    const bad = (async () => Response.json({ answers: { line: {} } })) as unknown as typeof fetch;
    const scorer = createSpotlightScorer({ baseUrl: "http://localhost:1", model: "m", fetchImpl: bad });
    await expect(scorer.score({ intent: "i", probe: "p", items: ["a"] })).rejects.toThrow(/missing scores/);
    const hang = ((_: URL, init: RequestInit) =>
      new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))))) as unknown as typeof fetch;
    const controller = new AbortController();
    const pending = createSpotlightScorer({ baseUrl: "http://localhost:1", model: "m", fetchImpl: hang }).score({
      intent: "i", probe: "p", items: ["a"], signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toThrow();
  });
});

function logFixture(): string {
  const lines: string[] = [];
  for (let i = 0; i < 400; i += 1) lines.push(`INFO step ${i} ok`);
  lines.splice(200, 0, "AssertionError expected 2 got 3", "src/foo.ts:42: mismatch", "[exit code 1]");
  return lines.join("\n");
}

describe("shapeToolOutput", () => {
  const base = { intent: "identify failing assertion", probe: "Which line explains the failure?", budgetChars: 600, scorer: lexicalScorer };

  test("keeps failure, location and exit lines and drops noise", async () => {
    const text = logFixture();
    const result = await shapeToolOutput({ ...base, text });
    expect(result.fallback).toBeUndefined();
    expect(result.text).toContain("AssertionError expected 2 got 3");
    expect(result.text).toContain("src/foo.ts:42: mismatch");
    expect(result.text).toContain("[exit code 1]");
    expect(result.text).toMatch(/\[\.\.\. lines \d+-\d+ omitted \.\.\.\]/);
    expect(result.shapedChars).toBeLessThan(result.originalChars / 4);
  });

  test("keeps the enclosing declaration of a selected line", async () => {
    const src = ["function checkTotals(a, b) {", ...Array.from({ length: 300 }, (_, i) => `  const v${i} = ${i};`), "  return total mismatch;", "}"].join("\n");
    const result = await shapeToolOutput({ ...base, intent: "total mismatch", probe: "mismatch", text: src });
    expect(result.text).toContain("function checkTotals(a, b) {");
    expect(result.text).toContain("return total mismatch;");
  });

  test("falls back visibly on scorer failure, bad scores and oversize", async () => {
    const text = logFixture();
    const boom: ToolOutputScorer = { name: "boom", score: async () => { throw new Error("down"); } };
    const r1 = await shapeToolOutput({ ...base, text, scorer: boom });
    expect(r1.fallback).toBe("scorer_error");
    expect(r1.text).toBe(text);
    const nan: ToolOutputScorer = { name: "nan", score: async (r) => r.items.map(() => Number.NaN) };
    expect((await shapeToolOutput({ ...base, text, scorer: nan })).fallback).toBe("invalid_scores");
    const short: ToolOutputScorer = { name: "short", score: async () => [1] };
    expect((await shapeToolOutput({ ...base, text, scorer: short })).fallback).toBe("invalid_scores");
    const huge = "x\n".repeat(30_000);
    const r2 = await shapeToolOutput({ ...base, text: huge });
    expect(r2.fallback).toBe("oversized");
    expect(r2.text).toBe(huge);
    const big = "x".repeat(3 * 1024 * 1024);
    expect((await shapeToolOutput({ ...base, text: big, budgetChars: 4_000_000 })).fallback).toBe("oversized");
  });

  test("returns small output unchanged", async () => {
    const r = await shapeToolOutput({ ...base, text: "ok", budgetChars: 100 });
    expect(r.text).toBe("ok");
    expect(r.fallback).toBe("within_budget");
  });

  test("repeated lines score equally and output stays in original order", async () => {
    const text = [...Array.from({ length: 200 }, () => "retry failing assertion"), "tail"].join("\n");
    const scores = await lexicalScorer.score({ intent: "failing assertion", probe: "p", items: text.split("\n") });
    expect(new Set(scores.slice(0, 200)).size).toBe(1);
  });
});

describe("shadow mode", () => {
  test("reports counts only and cannot change the input", async () => {
    const text = logFixture();
    const reports: ShadowReport[] = [];
    await observeToolOutput({ scorer: lexicalScorer, intent: () => "identify failing assertion", budgetChars: 600, onReport: (r) => reports.push(r) }, "bash", text);
    expect(text).toBe(logFixture());
    expect(reports).toHaveLength(1);
    expect(reports[0]!.shapedChars).toBeLessThan(reports[0]!.originalChars);
    expect(JSON.stringify(reports[0])).not.toContain("AssertionError");
  });

  test("a failing shaping is reported with a fallback reason", async () => {
    const reports: ShadowReport[] = [];
    const intent = () => { throw new Error("boom"); };
    await observeToolOutput({ scorer: lexicalScorer, intent, onReport: (r) => reports.push(r) }, "bash", "a\nb");
    expect(reports).toHaveLength(1);
    expect(reports[0]!.fallback).toBe("scorer_error");
    expect(reports[0]!.detail).toBe("Error");
  });

  test("a throwing reporter never escapes", async () => {
    await observeToolOutput({ scorer: lexicalScorer, intent: () => "x", budgetChars: 10, onReport: () => { throw new Error("no"); } }, "bash", "a\n".repeat(50));
  });
});
