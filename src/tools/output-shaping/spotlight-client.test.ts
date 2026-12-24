import { expect, test } from "bun:test";
import { createSpotlightScorer } from "./spotlight-client";

const hang = ((_u: unknown, init?: RequestInit) =>
  new Promise((_r, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
  })) as unknown as typeof fetch;

test("times out without AbortSignal.timeout", async () => {
  const s = createSpotlightScorer({ baseUrl: "http://127.0.0.1:1", model: "m", timeoutMs: 20, fetchImpl: hang });
  await expect(s.score({ intent: "i", probe: "p", items: ["a"] })).rejects.toThrow("aborted");
});

test("caller signal cancels", async () => {
  const s = createSpotlightScorer({ baseUrl: "http://127.0.0.1:1", model: "m", timeoutMs: 5000, fetchImpl: hang });
  const c = new AbortController();
  const p = s.score({ intent: "i", probe: "p", items: ["a"], signal: c.signal });
  c.abort();
  await expect(p).rejects.toThrow("aborted");
});
