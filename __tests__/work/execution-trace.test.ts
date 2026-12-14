/**
 * Harness evolution: structured execution traces and evidence-backed failure attribution
 * (rfcclub/anima#773).
 *
 * The trace is built from what the host already records (work sessions, tool events, stop causes)
 * plus fake-provider fixtures for one failure class each. Nothing here starts a provider, a tool or
 * a work: every fixture is data.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadWorkConfig } from "../../src/work/config";
import { WorkStore } from "../../src/work/store";
import {
  BoundedTraceSink,
  TRACE_VERSION,
  buildExecutionTrace,
  classifyFailure,
  compareTrajectories,
  traceFromStore,
  type TraceEvent,
  type TraceInput,
} from "../../src/work/execution-trace";

/** A trace input for one work/session/attempt with the host facts a real session already produces. */
function baseInput(over: Partial<TraceInput> = {}): TraceInput {
  return {
    workId: "wabc1234ef0",
    sessionId: "s1a2b3c4d5",
    attemptId: "attempt-1",
    agent: "finn",
    provider: "fake",
    model: "fake-model",
    profile: "work-engineer",
    runtime: { module: "anima", version: "0.1.41", adapter: "loop" },
    startedAt: "2026-12-08T00:00:00.000Z",
    endedAt: "2026-12-08T00:10:00.000Z",
    events: [],
    usage: { inputTokens: 1200, outputTokens: 300, costUsd: 0.0042 },
    // A receipt is verified only when it names the session it observed; this one covers `s1a2b3c4d5`.
    verifierReceipt: { kind: "pull-request", verified: true, sessionId: "s1a2b3c4d5", head: "a".repeat(40) },
    stopReason: "done",
    ...over,
  };
}

describe("execution trace: versioned and ordered", () => {
  test("carries the version, the three ids, model/profile and runtime version", () => {
    const trace = buildExecutionTrace(baseInput({
      events: [
        { seq: 1, at: "2026-12-08T00:00:01.000Z", kind: "provider-call", outcome: "ok", durationMs: 900, detail: { iteration: 1 } },
        { seq: 2, at: "2026-12-08T00:00:02.000Z", kind: "tool-call", outcome: "ok", durationMs: 10, detail: { tool: "bash" } },
      ],
    }));
    expect(trace.version).toBe(TRACE_VERSION);
    expect(trace.workId).toBe("wabc1234ef0");
    expect(trace.sessionId).toBe("s1a2b3c4d5");
    expect(trace.attemptId).toBe("attempt-1");
    expect(trace.harness).toEqual({ agent: "finn", provider: "fake", model: "fake-model", profile: "work-engineer", runtime: { module: "anima", version: "0.1.41", adapter: "loop" } });
    expect(trace.events.map((e) => e.seq)).toEqual([1, 2]);
    expect(trace.usage).toEqual({ inputTokens: 1200, outputTokens: 300, costUsd: 0.0042 });
    expect(trace.verifierReceipt).toEqual({ kind: "pull-request", verified: true, sessionId: "s1a2b3c4d5", head: "a".repeat(40) });
    expect(trace.stopReason).toBe("done");
  });

  test("events are sorted by sequence, so a restart that appends out of order still reads in order", () => {
    const trace = buildExecutionTrace(baseInput({
      events: [
        { seq: 3, at: "2026-12-08T00:00:03.000Z", kind: "tool-call", outcome: "ok" },
        { seq: 1, at: "2026-12-08T00:00:01.000Z", kind: "session-start", outcome: "ok" },
        { seq: 2, at: "2026-12-08T00:00:02.000Z", kind: "provider-call", outcome: "error" },
      ],
    }));
    expect(trace.events.map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  test("a duplicate sequence keeps the first event and reports the collision instead of hiding it", () => {
    const trace = buildExecutionTrace(baseInput({
      events: [
        { seq: 1, at: "2026-12-08T00:00:01.000Z", kind: "provider-call", outcome: "ok", detail: { iteration: 1 } },
        { seq: 1, at: "2026-12-08T00:00:01.500Z", kind: "provider-call", outcome: "error", detail: { iteration: 2 } },
      ],
    }));
    expect(trace.events).toHaveLength(1);
    expect(trace.events[0]!.outcome).toBe("ok");
    expect(trace.missingData).toContain("duplicate-event-seq:1");
  });

  test("a receipt is verified only when it names this session", () => {
    const unbound = buildExecutionTrace(baseInput({ attemptId: "unbound", verifierReceipt: { kind: "pull-request", verified: true, head: "a".repeat(40) } }));
    expect(unbound.verifierReceipt?.verified).toBe(false);
    const otherSession = buildExecutionTrace(baseInput({ attemptId: "other", verifierReceipt: { kind: "pull-request", verified: true, sessionId: "s9z8y7x6w5", head: "a".repeat(40) } }));
    expect(otherSession.verifierReceipt?.verified).toBe(false);
    const bound = buildExecutionTrace(baseInput({ attemptId: "bound" }));
    expect(bound.verifierReceipt?.verified).toBe(true);
    expect(bound.verifierReceipt?.sessionId).toBe("s1a2b3c4d5");
  });

  test("missing data is named, never invented", () => {
    const trace = buildExecutionTrace(baseInput({
      sessionId: "",
      endedAt: undefined,
      usage: undefined,
      verifierReceipt: undefined,
    }));
    expect(trace.missingData).toContain("session-id");
    expect(trace.missingData).toContain("ended-at");
    expect(trace.missingData).toContain("usage");
    expect(trace.missingData).toContain("verifier-receipt");
    expect(trace.sessionId).toBeNull();
    expect(trace.usage).toBeNull();
    expect(trace.verifierReceipt).toBeNull();
  });

  test("a blank end time is a gap like a blank session id, not a recorded value", () => {
    // `endedAt` must be normalized the same way as `sessionId`: an empty (or whitespace-only) string is absent.
    for (const blank of ["", "   "]) {
      const trace = buildExecutionTrace(baseInput({ endedAt: blank }));
      expect(trace.endedAt).toBeNull();
      expect(trace.missingData).toContain("ended-at");
    }
    const present = buildExecutionTrace(baseInput());
    expect(present.endedAt).toBe("2026-12-08T00:10:00.000Z");
    expect(present.missingData).not.toContain("ended-at");
  });
});

describe("execution trace: redaction by default", () => {
  test("secrets, identities and private memory never leave the trace", () => {
    const trace = buildExecutionTrace(baseInput({
      events: [{
        seq: 1, at: "2026-12-08T00:00:01.000Z", kind: "provider-call", outcome: "error",
        detail: {
          token: "ghp_" + "A".repeat(36),
          authorization: "Bearer abcdef0123456789abcdef0123456789",
          path: "/Users/user/.anima/work/private/repo",
          memory: "the owner said they were upset last Tuesday",
          note: "contact someone@example.com",
          iteration: 2,
        },
      }],
      verifierReceipt: { kind: "pull-request", verified: true, sessionId: "s1a2b3c4d5", head: "b".repeat(40), detail: { password: "hunter2hunter2hunter2" } },
    }));
    const serialized = JSON.stringify(trace);
    for (const secret of ["ghp_", "Bearer abcdef", "/Users/user", "upset last Tuesday", "someone@example.com", "hunter2hunter2hunter2"]) {
      expect(serialized).not.toContain(secret);
    }
    const detail = trace.events[0]!.detail as Record<string, unknown>;
    // Non-sensitive operational facts survive: redaction is not blanket erasure.
    expect(detail.iteration).toBe(2);
    expect(detail.token).toBe("[redacted]");
    expect(detail.memory).toBe("[redacted]");
    expect(trace.verifierReceipt?.detail).toEqual({ password: "[redacted]" });
  });

  test("a private value in any field of the trace is redacted, not only inside a known detail key", () => {
    const secret = "ghp_" + "B".repeat(36);
    const secretPath = "/Users/user/private/repo";
    const secretMail = "someone.else@example.com";
    const trace = buildExecutionTrace(baseInput({
      agent: `finn ${secretMail}`,
      provider: `fake ${secretPath}`,
      model: secret,
      profile: `work-engineer ${secretMail}`,
      runtime: { module: `anima ${secret}`, version: `0.1.41 ${secretPath}`, adapter: `loop ${secretMail}` },
      startedAt: `2026-12-08T00:00:00.000Z ${secretMail}`,
      endedAt: `2026-12-08T00:10:00.000Z ${secretPath}`,
      stopReason: `done ${secret}`,
      events: [{
        seq: 1, at: `2026-12-08T00:00:01.000Z ${secretMail}`, kind: `provider-call ${secretPath}`,
        outcome: `error ${secretMail}`, stopReason: `quota ${secret}`,
        detail: { message: `failed ${secret}`, [`note ${secretMail}`]: secretPath },
      }],
      verifierReceipt: { kind: `pull-request ${secretPath}`, verified: true, sessionId: "s1a2b3c4d5", head: `b`.repeat(40), detail: { note: secret } },
    }));
    const serialized = JSON.stringify(trace);
    for (const privateValue of ["ghp_", secretPath, secretMail]) expect(serialized).not.toContain(privateValue);
    // The structured fields are still there, marked rather than dropped.
    expect(trace.harness.model).toContain("[redacted]");
    expect(trace.stopReason).toContain("[redacted]");
  });

  test("operational token counters are not mistaken for credentials", () => {
    const trace = buildExecutionTrace(baseInput({
      events: [{
        seq: 1, at: "2026-12-08T00:00:01.000Z", kind: "provider-call", outcome: "ok",
        detail: { inputTokens: 1200, outputTokens: 300, tokenCount: 4, max_tokens: 8000, token: "ghp_" + "C".repeat(36) },
      }],
    }));
    const detail = trace.events[0]!.detail as Record<string, unknown>;
    // Counters are the operational facts a reader needs; only the credential-shaped key is redacted.
    expect(detail.inputTokens).toBe(1200);
    expect(detail.outputTokens).toBe(300);
    expect(detail.tokenCount).toBe(4);
    expect(detail.max_tokens).toBe(8000);
    expect(detail.token).toBe("[redacted]");
  });

  test("an operational field that merely mentions identity or memory survives; its content is still redacted", () => {
    const trace = buildExecutionTrace(baseInput({
      events: [{
        seq: 1, at: "2026-12-08T00:00:01.000Z", kind: "session-start", outcome: "ok",
        detail: {
          // Operational facts whose names happen to contain a sensitive word: a harness label, a backend, a path.
          identityVersion: "0.1.41", memoryBackend: "sqlite", transcriptPath: "data/transcripts/w.md",
          iteration: 2,
          // A column that names identity *content* stays redacted, whatever it holds.
          agentIdentity: "finn", ownerMemory: "the owner was upset",
        },
      }],
    }));
    const detail = trace.events[0]!.detail as Record<string, unknown>;
    // Non-sensitive operational facts survive: redaction is not blanket erasure of a whole field name.
    expect(detail.identityVersion).toBe("0.1.41");
    expect(detail.memoryBackend).toBe("sqlite");
    expect(detail.transcriptPath).toBe("data/transcripts/w.md");
    expect(detail.iteration).toBe(2);
    // The value under a column that names private memory or identity is still replaced.
    expect(detail.agentIdentity).toBe("[redacted]");
    expect(detail.ownerMemory).toBe("[redacted]");
    expect(JSON.stringify(trace)).not.toContain("upset");
  });

  test("redaction is applied to free text too, not only to column names", () => {
    const trace = buildExecutionTrace(baseInput({
      events: [{
        seq: 1, at: "2026-12-08T00:00:01.000Z", kind: "tool-call", outcome: "error",
        detail: { message: `clone failed for https://user:sk-${"a".repeat(32)}@example.invalid/repo` },
      }],
    }));
    const message = (trace.events[0]!.detail as { message: string }).message;
    expect(message).not.toContain("sk-");
    expect(message).toContain("[redacted]");
  });
});

describe("execution trace: bounded storage", () => {
  test("a long session is truncated to the newest events and says so", () => {
    const events = Array.from({ length: 400 }, (_, i) => ({
      seq: i + 1, at: new Date(Date.parse("2026-12-08T00:00:00.000Z") + i * 1000).toISOString(),
      kind: "provider-call" as const, outcome: "ok" as const, detail: { iteration: i + 1 },
    }));
    const trace = buildExecutionTrace(baseInput({ events }));
    expect(trace.events.length).toBeLessThanOrEqual(trace.limits.maxEvents);
    expect(trace.events.at(-1)!.seq).toBe(400);
    expect(trace.events[0]!.seq).toBe(400 - trace.limits.maxEvents + 1);
    expect(trace.missingData).toContain(`truncated-events:${400 - trace.limits.maxEvents}`);
  });

  test("an oversized event detail is capped, keeping the event itself", () => {
    const trace = buildExecutionTrace(baseInput({
      events: [{ seq: 1, at: "2026-12-08T00:00:01.000Z", kind: "tool-call", outcome: "ok", detail: { output: "x".repeat(50_000) } }],
    }));
    const detail = trace.events[0]!.detail as { output: string };
    expect(trace.events).toHaveLength(1);
    expect(detail.output.length).toBeLessThanOrEqual(trace.limits.maxDetailChars);
    expect(trace.missingData).toContain("detail-truncated:1");
  });

  test("a long history stays small in total, and its diagnostics are summarized rather than unbounded", () => {
    // Every event duplicates the previous sequence and carries an oversized detail: two diagnostics per event.
    const events: TraceEvent[] = [];
    for (let i = 0; i < 2_000; i++) {
      const seq = Math.floor(i / 2) + 1;
      events.push({
        seq, at: new Date(Date.parse("2026-12-08T00:00:00.000Z") + i * 1000).toISOString(),
        kind: "tool-call", outcome: "ok", detail: { output: "x".repeat(20_000), [`field${i}`]: "y".repeat(500) },
      });
    }
    const trace = buildExecutionTrace(baseInput({ events }));
    expect(JSON.stringify(trace).length).toBeLessThan(1_500_000);
    expect(trace.events.length).toBeLessThanOrEqual(trace.limits.maxEvents);
    expect(trace.missingData.length).toBeLessThanOrEqual(trace.limits.maxMissingData);
    expect(trace.missingData.some((entry) => entry.startsWith("omitted-diagnostics:"))).toBe(true);
    // Every event detail is inside the per-event bound, so the bound is not merely the event count.
    for (const event of trace.events) expect(JSON.stringify(event.detail ?? {}).length).toBeLessThanOrEqual(trace.limits.maxDetailChars);
  });

  test("an invalid limit falls back to the default instead of switching a bound off", () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 0.5]) {
      const trace = buildExecutionTrace(baseInput(), { limits: { maxEvents: bad, maxDetailChars: bad, maxMissingData: bad } });
      expect(trace.limits.maxEvents).toBeGreaterThanOrEqual(1);
      expect(trace.limits.maxDetailChars).toBeGreaterThanOrEqual(1);
      expect(trace.limits.maxMissingData).toBeGreaterThanOrEqual(1);
    }
  });

  test("an oversized verifier receipt detail is bounded too", () => {
    const trace = buildExecutionTrace(baseInput({
      verifierReceipt: { kind: "pull-request", verified: true, sessionId: "s1a2b3c4d5", head: "a".repeat(40), detail: { output: "z".repeat(50_000) } },
    }));
    expect(JSON.stringify(trace.verifierReceipt?.detail ?? {}).length).toBeLessThanOrEqual(trace.limits.maxDetailChars);
  });

  test("a tiny detail bound is respected strictly, even by the truncation marker", () => {
    const oversized = (maxDetailChars: number) => buildExecutionTrace(baseInput({
      events: [{ seq: 1, at: "2026-12-08T00:00:01.000Z", kind: "tool-call", outcome: "ok", detail: { a: "x".repeat(500), b: "y".repeat(500) } }],
      verifierReceipt: { kind: "pull-request", verified: true, sessionId: "s1a2b3c4d5", head: "a".repeat(40), detail: { a: "z".repeat(500), b: "w".repeat(500) } },
    }), { limits: { maxDetailChars } });
    // The bound the trace reports is the bound that actually holds, so the marker row is inside it as well.
    for (const maxDetailChars of [1, 2, 5, 10, 19, 64]) {
      const trace = oversized(maxDetailChars);
      const bound = trace.limits.maxDetailChars;
      expect(bound).toBeLessThanOrEqual(Math.max(maxDetailChars, 64));
      expect(JSON.stringify(trace.events[0]!.detail ?? {}).length).toBeLessThanOrEqual(bound);
      expect(JSON.stringify(trace.verifierReceipt?.detail ?? {}).length).toBeLessThanOrEqual(bound);
      expect(trace.missingData).toContain("detail-truncated:1");
    }
    // A bound that can hold the smallest writable row is used as asked, not raised.
    expect(oversized(64).limits.maxDetailChars).toBe(64);
  });

  test("a bounded sink keeps one trace per work and attempt, newest wins, total work is capped", () => {
    const sink = new BoundedTraceSink({ maxTracesPerWork: 2, maxWorks: 2 });
    sink.put(buildExecutionTrace(baseInput({ attemptId: "a1" })));
    sink.put(buildExecutionTrace(baseInput({ attemptId: "a2" })));
    sink.put(buildExecutionTrace(baseInput({ attemptId: "a3" })));
    expect(sink.forWork("wabc1234ef0").map((t) => t.attemptId)).toEqual(["a2", "a3"]);
    sink.put(buildExecutionTrace(baseInput({ workId: "wsecond001", attemptId: "a1" })));
    sink.put(buildExecutionTrace(baseInput({ workId: "wthird0001", attemptId: "a1" })));
    expect(sink.works()).toHaveLength(2);
    expect(sink.works()).toContain("wthird0001");
    expect(sink.works()).not.toContain("wabc1234ef0");
  });

  test("an invalid sink bound falls back to the default instead of switching the bound off", () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 0.5]) {
      const kept = new BoundedTraceSink({ maxTracesPerWork: bad, maxWorks: bad });
      // The default keeps 5 traces per work, so the 6th evicts the first rather than growing without a bound.
      for (let i = 1; i <= 6; i++) kept.put(buildExecutionTrace(baseInput({ attemptId: `a${i}` })));
      expect(kept.forWork("wabc1234ef0").map((t) => t.attemptId)).toEqual(["a2", "a3", "a4", "a5", "a6"]);
      // The default keeps 100 works, so work 101 evicts the oldest.
      for (let i = 1; i <= 101; i++) kept.put(buildExecutionTrace(baseInput({ workId: `w${String(i).padStart(10, "0")}`, attemptId: "a1" })));
      expect(kept.works()).toHaveLength(100);
      expect(kept.works()).toContain("w0000000101");
    }
  });
});

describe("failure attribution: one fake-provider fixture per class", () => {
  test("provider/quota: a provider error with a quota message and no tool action", () => {
    const trace = buildExecutionTrace(baseInput({
      stopReason: "quota",
      verifierReceipt: null,
      events: [
        { seq: 1, at: "2026-12-08T00:00:01.000Z", kind: "provider-call", outcome: "error", durationMs: 1200, detail: { code: "QUOTA_EXHAUSTED", message: "429 rate limit" } },
      ],
    }));
    const diagnosis = classifyFailure(trace);
    expect(diagnosis.class).toBe("provider-quota");
    expect(diagnosis.confidence).toBeGreaterThan(0.5);
    expect(diagnosis.evidence.map((e) => e.seq)).toEqual([1]);
    expect(diagnosis.hypothesis?.module).toBe("src/providers");
    expect(diagnosis.modelBlame).toBe(false);
  });

  test("tool/policy: a refused tool call whose own result names the policy gate", () => {
    const trace = buildExecutionTrace(baseInput({
      stopReason: "blocked",
      verifierReceipt: null,
      events: [
        { seq: 1, at: "2026-12-08T00:00:01.000Z", kind: "provider-call", outcome: "ok" },
        { seq: 2, at: "2026-12-08T00:00:02.000Z", kind: "tool-call", outcome: "blocked", detail: { tool: "bash", message: "Error: path is outside the allowed roots (policy)" } },
      ],
    }));
    const diagnosis = classifyFailure(trace);
    expect(diagnosis.class).toBe("tool-policy");
    expect(diagnosis.evidence.map((e) => e.seq)).toEqual([2]);
    expect(diagnosis.hypothesis?.module).toContain("src/tools");
  });

  test("context overflow: the provider rejected the request for length, distinct from quota", () => {
    const trace = buildExecutionTrace(baseInput({
      stopReason: "provider_error",
      verifierReceipt: null,
      usage: { inputTokens: 199_000, outputTokens: 12, costUsd: 0.5 },
      events: [
        { seq: 1, at: "2026-12-08T00:00:01.000Z", kind: "provider-call", outcome: "error", detail: { message: "maximum context length exceeded: 199000 tokens > 128000" } },
      ],
    }));
    const diagnosis = classifyFailure(trace);
    expect(diagnosis.class).toBe("context-overflow");
    expect(diagnosis.hypothesis?.module).toContain("src/session");
  });

  test("loop: repeated identical tool calls with no progress", () => {
    const repeated = (seq: number): TraceEvent => ({
      seq, at: new Date(Date.parse("2026-12-08T00:00:00.000Z") + seq * 1000).toISOString(),
      kind: "tool-call", outcome: "ok", detail: { tool: "bash", argumentDigest: "c".repeat(64) },
    });
    const trace = buildExecutionTrace(baseInput({
      stopReason: "max_reached",
      verifierReceipt: null,
      events: [repeated(1), repeated(2), repeated(3), repeated(4)],
    }));
    const diagnosis = classifyFailure(trace);
    expect(diagnosis.class).toBe("loop");
    expect(diagnosis.evidence.length).toBeGreaterThanOrEqual(2);
    expect(diagnosis.hypothesis?.module).toBe("src/work");
  });

  test("premature completion: the run stopped done with no verifier receipt and no tool action", () => {
    const trace = buildExecutionTrace(baseInput({
      stopReason: "done",
      verifierReceipt: null,
      events: [
        { seq: 1, at: "2026-12-08T00:00:01.000Z", kind: "provider-call", outcome: "ok", detail: { iteration: 1 } },
        { seq: 2, at: "2026-12-08T00:00:02.000Z", kind: "session-stop", outcome: "ok", stopReason: "done" },
      ],
    }));
    const diagnosis = classifyFailure(trace);
    expect(diagnosis.class).toBe("premature-completion");
    expect(diagnosis.evidence.map((e) => e.seq)).toEqual([2]);
    expect(diagnosis.hypothesis?.module).toBe("src/work");
    expect(diagnosis.modelBlame).toBe(false);
  });

  test("premature completion: an unverified receipt is no receipt, so the run still stopped early", () => {
    // The receipt does not name the session it verified, so the builder reports `verified: false`. A `done` stop with
    // an unverified receipt is exactly the premature completion the class names, not an unattributable failure.
    const trace = buildExecutionTrace(baseInput({
      stopReason: "done",
      verifierReceipt: { kind: "pull-request", verified: true, head: "e".repeat(40) },
      events: [
        { seq: 1, at: "2026-12-08T00:00:01.000Z", kind: "provider-call", outcome: "ok", detail: { iteration: 1 } },
        { seq: 2, at: "2026-12-08T00:00:02.000Z", kind: "session-stop", outcome: "ok", stopReason: "done" },
      ],
    }));
    expect(trace.verifierReceipt?.verified).toBe(false);
    const diagnosis = classifyFailure(trace);
    expect(diagnosis.class).toBe("premature-completion");
    expect(diagnosis.evidence.map((e) => e.seq)).toEqual([2]);
  });

  test("loop: an unverified receipt does not hide a repeated tool call", () => {
    const repeated = (seq: number): TraceEvent => ({
      seq, at: new Date(Date.parse("2026-12-08T00:00:00.000Z") + seq * 1000).toISOString(),
      kind: "tool-call", outcome: "ok", detail: { tool: "bash", argumentDigest: "d".repeat(64) },
    });
    const trace = buildExecutionTrace(baseInput({
      stopReason: "max_reached",
      verifierReceipt: { kind: "pull-request", verified: true, head: "e".repeat(40) },
      events: [repeated(1), repeated(2), repeated(3)],
    }));
    expect(trace.verifierReceipt?.verified).toBe(false);
    expect(classifyFailure(trace).class).toBe("loop");
  });

  test("a verified receipt keeps a done stop out of the premature class", () => {
    const trace = buildExecutionTrace(baseInput({
      stopReason: "done",
      events: [{ seq: 1, at: "2026-12-08T00:00:01.000Z", kind: "session-stop", outcome: "ok", stopReason: "done" }],
    }));
    expect(trace.verifierReceipt?.verified).toBe(true);
    expect(classifyFailure(trace).class).toBe("unknown");
  });

  test("runtime fault: an exception inside the harness, not the provider", () => {
    const trace = buildExecutionTrace(baseInput({
      stopReason: "worker_error",
      verifierReceipt: null,
      events: [
        { seq: 1, at: "2026-12-08T00:00:01.000Z", kind: "runtime-fault", outcome: "error", detail: { fault: "vm-start-failed" } },
      ],
    }));
    const diagnosis = classifyFailure(trace);
    expect(diagnosis.class).toBe("runtime-fault");
    expect(diagnosis.evidence.map((e) => e.seq)).toEqual([1]);
    expect(diagnosis.hypothesis?.module).toContain("src/work");
  });

  test("a quota stop cites the stop event, not an earlier successful provider call", () => {
    const trace = buildExecutionTrace(baseInput({
      stopReason: "quota",
      verifierReceipt: null,
      events: [
        { seq: 1, at: "2026-12-08T00:00:01.000Z", kind: "provider-call", outcome: "ok", detail: { iteration: 1 } },
        { seq: 2, at: "2026-12-08T00:00:02.000Z", kind: "session-stop", outcome: "ok", stopReason: "quota" },
      ],
    }));
    const diagnosis = classifyFailure(trace);
    expect(diagnosis.class).toBe("provider-quota");
    // The successful call is not evidence of exhaustion; the recorded stop is.
    expect(diagnosis.evidence.map((e) => e.seq)).toEqual([2]);
    expect(diagnosis.evidence[0]!.reason).toContain("quota stop");
  });

  test("the runtime-fault matcher is anchored: \"worker\" inside an ordinary message is not a fault", () => {
    const trace = buildExecutionTrace(baseInput({
      stopReason: "provider_error",
      verifierReceipt: null,
      events: [
        { seq: 1, at: "2026-12-08T00:00:01.000Z", kind: "provider-call", outcome: "error", detail: { message: "the network worker timed out" } },
      ],
    }));
    expect(classifyFailure(trace).class).not.toBe("runtime-fault");
    const anchored = buildExecutionTrace(baseInput({
      stopReason: "worker_error",
      verifierReceipt: null,
      events: [
        { seq: 1, at: "2026-12-08T00:00:01.000Z", kind: "provider-call", outcome: "error", detail: { message: "vm-start-failed: the sandbox refused to start" } },
      ],
    }));
    expect(classifyFailure(anchored).class).toBe("runtime-fault");
  });

  test("a successful provider call is not a runtime fault, even when its message starts with \"worker\"", () => {
    const trace = buildExecutionTrace(baseInput({
      stopReason: "interrupted",
      verifierReceipt: null,
      events: [
        { seq: 1, at: "2026-12-08T00:00:01.000Z", kind: "provider-call", outcome: "ok", detail: { message: "worker pool sized to 4" } },
      ],
    }));
    expect(classifyFailure(trace).class).not.toBe("runtime-fault");
    // The same message on a failed call still is one.
    const failed = buildExecutionTrace(baseInput({
      stopReason: "provider_error",
      verifierReceipt: null,
      events: [
        { seq: 1, at: "2026-12-08T00:00:01.000Z", kind: "provider-call", outcome: "error", detail: { message: "worker crashed" } },
      ],
    }));
    expect(classifyFailure(failed).class).toBe("runtime-fault");
  });

  test("unknown: no evidence means unknown, never a guess or model blame", () => {
    const trace = buildExecutionTrace(baseInput({ stopReason: "interrupted", verifierReceipt: null }));
    const diagnosis = classifyFailure(trace);
    expect(diagnosis.class).toBe("unknown");
    expect(diagnosis.confidence).toBe(0);
    expect(diagnosis.evidence).toEqual([]);
    expect(diagnosis.hypothesis).toBeNull();
    expect(diagnosis.modelBlame).toBe(false);
    expect(diagnosis.unknownReason).toContain("no evidence");
  });

  test("every class is machine-readable and every non-unknown diagnosis cites evidence", () => {
    const traces = [
      buildExecutionTrace(baseInput({ stopReason: "quota", verifierReceipt: null, events: [{ seq: 1, at: "2026-12-08T00:00:01.000Z", kind: "provider-call", outcome: "error", detail: { message: "quota exhausted" } }] })),
      buildExecutionTrace(baseInput({ stopReason: "worker_error", verifierReceipt: null, events: [{ seq: 1, at: "2026-12-08T00:00:01.000Z", kind: "runtime-fault", outcome: "error", detail: { fault: "vm-start-failed" } }] })),
    ];
    for (const trace of traces) {
      const diagnosis = classifyFailure(trace);
      expect(typeof diagnosis.class).toBe("string");
      expect(diagnosis.confidence).toBeGreaterThanOrEqual(0);
      expect(diagnosis.confidence).toBeLessThanOrEqual(1);
      expect(diagnosis.evidence.length).toBeGreaterThan(0);
      for (const ref of diagnosis.evidence) {
        expect(trace.events.some((event) => event.seq === ref.seq)).toBe(true);
        expect(typeof ref.reason).toBe("string");
      }
      expect(diagnosis.hypothesis).not.toBeNull();
      expect(typeof diagnosis.hypothesis!.scope).toBe("string");
      // Round-trips as JSON for the repair loop to consume.
      expect(JSON.parse(JSON.stringify(diagnosis)).class).toBe(diagnosis.class);
    }
  });
});

describe("passing and failing trajectories", () => {
  const passing = () => buildExecutionTrace(baseInput({
    attemptId: "attempt-passing",
    stopReason: "done",
    verifierReceipt: { kind: "pull-request", verified: true, sessionId: "s1a2b3c4d5", head: "d".repeat(40) },
    events: [
      { seq: 1, at: "2026-12-08T00:00:01.000Z", kind: "session-start", outcome: "ok" },
      { seq: 2, at: "2026-12-08T00:00:02.000Z", kind: "provider-call", outcome: "ok" },
      { seq: 3, at: "2026-12-08T00:00:03.000Z", kind: "tool-call", outcome: "ok", detail: { tool: "bash" } },
      { seq: 4, at: "2026-12-08T00:00:04.000Z", kind: "verifier-receipt", outcome: "ok" },
    ],
  }));
  const failing = () => buildExecutionTrace(baseInput({
    attemptId: "attempt-failing",
    stopReason: "max_reached",
    verifierReceipt: null,
    events: [
      { seq: 1, at: "2026-12-08T00:00:01.000Z", kind: "session-start", outcome: "ok" },
      { seq: 2, at: "2026-12-08T00:00:02.000Z", kind: "provider-call", outcome: "ok" },
      { seq: 3, at: "2026-12-08T00:00:03.000Z", kind: "tool-call", outcome: "ok", detail: { tool: "bash" } },
      { seq: 4, at: "2026-12-08T00:00:04.000Z", kind: "tool-call", outcome: "error", detail: { tool: "edit", message: "Error: old_string not found" } },
    ],
  }));

  test("the comparison names where the two diverge and what the failing run lacked", () => {
    const comparison = compareTrajectories(passing(), failing());
    expect(comparison.sameHarness).toBe(true);
    expect(comparison.firstDivergence).toEqual({ seq: 4, passing: "verifier-receipt", failing: "tool-call" });
    expect(comparison.missingInFailing).toContain("verifier-receipt");
    expect(comparison.stopReasonChanged).toEqual({ passing: "done", failing: "max_reached" });
  });

  test("events the failing run has beyond the shared prefix are still the divergence", () => {
    // The failing run repeats the passing run, then keeps acting after it: the extra event is the difference, not
    // something the length-capped loop may ignore.
    const failingLonger = buildExecutionTrace(baseInput({
      attemptId: "attempt-failing-longer",
      stopReason: "max_reached",
      verifierReceipt: null,
      events: [
        { seq: 1, at: "2026-12-08T00:00:01.000Z", kind: "session-start", outcome: "ok" },
        { seq: 2, at: "2026-12-08T00:00:02.000Z", kind: "provider-call", outcome: "ok" },
        { seq: 3, at: "2026-12-08T00:00:03.000Z", kind: "tool-call", outcome: "ok", detail: { tool: "bash" } },
        { seq: 4, at: "2026-12-08T00:00:04.000Z", kind: "tool-call", outcome: "error", detail: { tool: "bash", message: "Error: nonzero exit" } },
      ],
    }));
    const shorter = buildExecutionTrace(baseInput({
      attemptId: "attempt-passing-short",
      stopReason: "done",
      events: [
        { seq: 1, at: "2026-12-08T00:00:01.000Z", kind: "session-start", outcome: "ok" },
        { seq: 2, at: "2026-12-08T00:00:02.000Z", kind: "provider-call", outcome: "ok" },
        { seq: 3, at: "2026-12-08T00:00:03.000Z", kind: "tool-call", outcome: "ok", detail: { tool: "bash" } },
      ],
    }));
    const comparison = compareTrajectories(shorter, failingLonger);
    expect(comparison.sameHarness).toBe(true);
    expect(comparison.firstDivergence).toEqual({ seq: 4, passing: null, failing: "tool-call" });

    // The mirror case: the passing run continued and the failing run stopped, so the missing step is the divergence.
    const mirror = compareTrajectories(failingLonger, shorter);
    expect(mirror.sameHarness).toBe(true);
    expect(mirror.firstDivergence).toEqual({ seq: 4, passing: "tool-call", failing: null });
  });

  test("a passing run that continues past the failing one ends the divergence too", () => {
    const comparison = compareTrajectories(passing(), buildExecutionTrace(baseInput({
      attemptId: "attempt-failing-short",
      stopReason: "max_reached",
      verifierReceipt: null,
      events: [
        { seq: 1, at: "2026-12-08T00:00:01.000Z", kind: "session-start", outcome: "ok" },
        { seq: 2, at: "2026-12-08T00:00:02.000Z", kind: "provider-call", outcome: "ok" },
        { seq: 3, at: "2026-12-08T00:00:03.000Z", kind: "tool-call", outcome: "ok", detail: { tool: "bash" } },
      ],
    })));
    expect(comparison.firstDivergence).toEqual({ seq: 4, passing: "verifier-receipt", failing: null });
  });

  test("harness identity does not depend on property order", () => {
    const trace = buildExecutionTrace(baseInput({ attemptId: "order-1" }));
    // Same harness values, keys inserted in a different order: still one harness.
    const reordered = {
      ...trace,
      harness: {
        runtime: { adapter: trace.harness.runtime.adapter, version: trace.harness.runtime.version, module: trace.harness.runtime.module },
        profile: trace.harness.profile,
        model: trace.harness.model,
        provider: trace.harness.provider,
        agent: trace.harness.agent,
      },
    } as typeof trace;
    expect(JSON.stringify(reordered.harness)).not.toBe(JSON.stringify(trace.harness));
    expect(compareTrajectories(trace, reordered).sameHarness).toBe(true);
  });

  test("a comparison of traces from different harnesses says so rather than comparing silently", () => {
    const other = buildExecutionTrace(baseInput({ model: "other-model" }));
    const comparison = compareTrajectories(passing(), other);
    expect(comparison.sameHarness).toBe(false);
    expect(comparison.firstDivergence).toBeNull();
  });

  test("the classifier agrees with the comparison: the failing run is a tool/policy repair, the passing run is not a failure", () => {
    const diagnosis = classifyFailure(failing());
    expect(diagnosis.class).toBe("tool-policy");
    expect(diagnosis.hypothesis?.scope).toBe("tool-argument");
    const passingDiagnosis = classifyFailure(passing());
    expect(passingDiagnosis.class).toBe("unknown");
    expect(passingDiagnosis.unknownReason).toContain("no evidence");
  });
});

describe("collecting a trace from the existing work instrumentation", () => {
  /** A real work store row set: one work, one reserved and closed session, one tool call. */
  function fixture(stopCause = "quota") {
    const dir = mkdtempSync(join(tmpdir(), "trace-src-"));
    const store = WorkStore.open(join(dir, "work.db"), { rootBase: join(dir, "roots") });
    const work = store.createWork({ repo: "test/repo", issue: 773, approvedDigest: "d1d1d1d1d1d1", config: loadWorkConfig({}) }).work;
    const reservation = store.reserveSession(work.workId, { jobId: "job-1", claimId: "claim-1" }, "loop");
    if (!reservation.ok) throw new Error("failed to reserve");
    const session = reservation.session;
    const stepId = store.beginStep({ workId: work.workId, sessionId: "conv-1", seq: 1, kind: "tool", toolName: "bash", workSessionId: session.sessionId });
    store.endStep(stepId, "completed");
    store.closeSession(session.sessionId, { iterations: 1, execMs: 1_000, stopCause });
    return { dir, store, work, session };
  }

  test("uses the recorded sessions, events and stop cause, with named gaps and no invention", () => {
    const { dir, store, work, session } = fixture();
    try {
      const trace = traceFromStore(store, { workId: work.workId, sessionId: session.sessionId, attemptId: "attempt-2", profile: "work-engineer" });
      expect(trace).not.toBeNull();
      expect(trace!.workId).toBe(work.workId);
      expect(trace!.sessionId).toBe(session.sessionId);
      expect(trace!.harness.agent).toBe(work.author);
      expect(trace!.harness.provider).toBe(work.provider);
      expect(trace!.harness.model).toBe(work.model);
      expect(trace!.stopReason).toBe("quota");
      expect(trace!.events.map((e) => e.kind)).toEqual(["session-start", "tool-call", "session-stop"]);
      expect(trace!.events.map((e) => e.seq)).toEqual([...trace!.events.map((e) => e.seq)].sort((a, b) => a - b));
      expect((trace!.events[1]!.detail as { tool: string }).tool).toBe("bash");
      // The store holds no verifier receipt and no cost for this session: both are named, not guessed.
      expect(trace!.verifierReceipt).toBeNull();
      expect(trace!.missingData).toContain("verifier-receipt");
      expect(trace!.missingData).toContain("usage");
      expect(store.listSessions(work.workId)).toHaveLength(1);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test("a pull request recorded after the session closed is metadata, not a verifier receipt for that session", () => {
    const { dir, store, work, session } = fixture();
    try {
      store.recordPullRequest(work.workId, { number: 7, head: "f".repeat(40), url: "https://example.invalid/pull/7" });
      const trace = traceFromStore(store, { workId: work.workId, sessionId: session.sessionId, attemptId: "a", profile: "work-engineer" });
      // The pointer is kept, but it was recorded after this session ended and names no session or revision it saw.
      expect(trace!.pullRequest).toEqual({ number: 7, head: "f".repeat(40) });
      expect(trace!.verifierReceipt).toBeNull();
      expect(trace!.missingData).toContain("verifier-receipt");
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test("a tool step that the store closed still has an unknown outcome: closing is not success", () => {
    const { dir, store, work, session } = fixture();
    try {
      const trace = traceFromStore(store, { workId: work.workId, sessionId: session.sessionId, attemptId: "a", profile: "work-engineer" });
      const toolEvent = trace!.events.find((event) => event.kind === "tool-call")!;
      // `endStep(stepId, "completed")` closed the marker; no tool result was recorded, so no outcome is claimed.
      expect(toolEvent.outcome).toBe("unknown");
      expect((toolEvent.detail as { stepState: string }).stepState).toBe("closed");
      expect((toolEvent.detail as { resultRecorded: boolean }).resultRecorded).toBe(false);
      expect(trace!.missingData).toContain("tool-outcomes-unknown:1");
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test("a step recorded without a work session is reported as unattributed, never dropped silently", () => {
    const { dir, store, work, session } = fixture();
    try {
      store.beginStep({ workId: work.workId, sessionId: "conv-2", seq: 2, kind: "tool", toolName: "read" });
      const trace = traceFromStore(store, { workId: work.workId, sessionId: session.sessionId, attemptId: "a", profile: "work-engineer" });
      const toolEvents = trace!.events.filter((event) => event.kind === "tool-call");
      expect(toolEvents).toHaveLength(1);
      expect(trace!.missingData).toContain("unattributed-steps:1");
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test("a step recorded for another work session is counted, not dropped silently", () => {
    const { dir, store, work, session } = fixture();
    try {
      // A second session of the same work owns this step: it is not this trace's action, but its absence from the
      // trace has to be named, or the trace looks complete when it is not.
      const other = store.reserveSession(work.workId, { jobId: "job-2", claimId: "claim-2" }, "loop");
      if (!other.ok) throw new Error("failed to reserve");
      store.beginStep({ workId: work.workId, sessionId: "conv-3", seq: 2, kind: "tool", toolName: "read", workSessionId: other.session.sessionId });
      const trace = traceFromStore(store, { workId: work.workId, sessionId: session.sessionId, attemptId: "a", profile: "work-engineer" });
      expect(trace!.events.filter((event) => event.kind === "tool-call")).toHaveLength(1);
      expect(trace!.missingData).toContain("steps-other-session:1");
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test("the conversation-session identifier the store holds does not reach the trace", () => {
    const { dir, store, work, session } = fixture();
    try {
      const trace = traceFromStore(store, { workId: work.workId, sessionId: session.sessionId, attemptId: "a", profile: "work-engineer" });
      // The work session id is the trace's own session; the relay conversation id is unrelated and is not exported.
      expect(JSON.stringify(trace)).not.toContain("conv-1");
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test("an unknown session or work is reported as absent, never as an empty trace", () => {
    const { dir, store, work } = fixture();
    try {
      expect(traceFromStore(store, { workId: work.workId, sessionId: "smissing", attemptId: "a", profile: "p" })).toBeNull();
      expect(traceFromStore(store, { workId: "wmissing", sessionId: "smissing", attemptId: "a", profile: "p" })).toBeNull();
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test("a trace collected from the store classifies its recorded stop cause from the stop event", () => {
    const { dir, store, work, session } = fixture();
    try {
      const trace = traceFromStore(store, { workId: work.workId, sessionId: session.sessionId, attemptId: "a", profile: "work-engineer" });
      const diagnosis = classifyFailure(trace!);
      expect(diagnosis.class).toBe("provider-quota");
      // The citation is the session stop, not the tool call and not an earlier provider call.
      const stop = trace!.events.find((event) => event.kind === "session-stop")!;
      expect(diagnosis.evidence.map((e) => e.seq)).toEqual([stop.seq]);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test("an open pull request does not verify a done session, and an unattributed step still counts", () => {
    const { dir, store, work, session } = fixture("done");
    try {
      // The pointer is recorded for the work, but no observation binds it to this session or a revision it saw.
      store.recordPullRequest(work.workId, { number: 7, head: "f".repeat(40), url: "https://example.invalid/pull/7" });
      // A tool step no work session claims: it must be counted, not dropped.
      store.beginStep({ workId: work.workId, sessionId: "conv-2", seq: 2, kind: "tool", toolName: "read" });

      const trace = traceFromStore(store, { workId: work.workId, sessionId: session.sessionId, attemptId: "a", profile: "work-engineer" });
      // An open PR is metadata: it cannot make the receipt verified and hide the early stop.
      expect(trace!.pullRequest).toEqual({ number: 7, head: "f".repeat(40) });
      expect(trace!.verifierReceipt).toBeNull();
      expect(classifyFailure(trace!).class).toBe("premature-completion");
      // The step with no work session is accounted for in the trace's own missing data.
      expect(trace!.missingData).toContain("unattributed-steps:1");
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});
