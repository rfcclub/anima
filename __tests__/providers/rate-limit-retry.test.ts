import { describe, expect, test } from "bun:test";
import { ModeRouter } from "../../src/providers/router";
import { CircuitBreaker } from "../../src/providers/circuit-breaker";
import { parseRetryAfterMs } from "../../src/providers/openai-v1-chat";
import { ProviderError, type Provider } from "../../src/providers/interface";
import {
  RATE_LIMIT_MAX_WAIT_MS, isTransientProviderFailure, providerRetryWaitMs, retryTransientProviderQuery,
} from "../../src/providers/transient-retry";
import type { ModeMap } from "../../src/config/types";

const limited = (retryAfterMs?: number) => new ProviderError("RATE_LIMITED", "fixture", "too many requests", 429, retryAfterMs);

describe("rate-limit answers (#1487)", () => {
  test("a 429 is transient; auth and invalid requests are not", () => {
    expect(isTransientProviderFailure(limited())).toBe(true);
    expect(isTransientProviderFailure(new ProviderError("AUTH_ERROR", "fixture", "bad key", 401))).toBe(false);
    expect(isTransientProviderFailure(new ProviderError("SERVER_ERROR", "fixture", "bad request", 400))).toBe(false);
  });

  test("the wait honors Retry-After and caps it", () => {
    expect(providerRetryWaitMs(limited(2_000), 0, 1_000)).toBe(2_000);
    expect(providerRetryWaitMs(limited(10 * 60_000), 0, 1_000)).toBe(RATE_LIMIT_MAX_WAIT_MS);
    expect(providerRetryWaitMs(limited(), 1, 1_000)).toBe(2_000);
  });

  test("a 429 then success completes, and an abort ends the wait", async () => {
    let calls = 0;
    const out = await retryTransientProviderQuery(async () => {
      calls += 1;
      if (calls === 1) throw limited(5);
      return "ok";
    });
    expect(out).toBe("ok");
    const ac = new AbortController();
    let n = 0;
    const started = Date.now();
    const pending = retryTransientProviderQuery(async () => { n += 1; throw limited(20_000); }, { signal: ac.signal });
    setTimeout(() => ac.abort(), 20);
    await expect(pending).rejects.toBeInstanceOf(ProviderError);
    expect(n).toBe(1);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test("Retry-After parses seconds and dates", () => {
    expect(parseRetryAfterMs("3")).toBe(3_000);
    expect(parseRetryAfterMs("Wed, 21 Oct 2015 07:28:05 GMT", Date.parse("Wed, 21 Oct 2015 07:28:00 GMT"))).toBe(5_000);
    expect(parseRetryAfterMs("soon")).toBeUndefined();
    expect(parseRetryAfterMs(null)).toBeUndefined();
  });
});

describe("an exhausted chain keeps the rate limit (#1487)", () => {
  const modeMap = { chatting: [], programming: [], image: [], private: [], philosophy: [], creative: [] } as ModeMap;
  const registry = {
    resolve: (ref: string) => {
      const provider = { id: ref.slice(ref.lastIndexOf("@") + 1), models: [{ id: "m" }] };
      return { provider, model: { id: "m" } };
    },
  };
  const run = async (errors: ProviderError[]) => {
    let i = 0;
    const router = new ModeRouter(registry as never, modeMap, {
      providerConfig: { type: "a", model: "m", retry: 1, fallback: [{ type: "b", model: "m", retry: 1 }] } as never,
      breaker: new CircuitBreaker(`${process.env.TMPDIR ?? "/tmp"}/rl-breaker-${Math.random()}.json`),
      createProvider: (): Provider => ({ name: "x", async query() { throw errors[i++ % errors.length]; } }),
    });
    const settled: unknown = await router
      .query({ messages: [{ role: "user", content: "hi" }], agent: "t", mode: "auto" } as never, "chatting")
      .catch((e: unknown) => e);
    return settled as ProviderError;
  };

  test("all entries rate limited: RATE_LIMITED, 429, longest Retry-After", async () => {
    const err = await run([limited(1_000), limited(4_000)]);
    expect(err.code).toBe("RATE_LIMITED");
    expect(err.status).toBe(429);
    expect(err.retryAfterMs).toBe(4_000);
  });

  test("a mix of causes stays a server error with no status", async () => {
    const err = await run([limited(), new ProviderError("SERVER_ERROR", "x", "boom")]);
    expect(err.code).toBe("SERVER_ERROR");
    expect(err.status).toBeUndefined();
  });
});
