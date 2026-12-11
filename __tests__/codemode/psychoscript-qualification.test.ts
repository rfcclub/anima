/**
 * anima #427: qualification of psychoscript as the guest engine for a model-written program.
 *
 * Three groups. The escape set proves each refusal for the expected reason and pairs it with a granted-function
 * control. The known limits pin what the engine does NOT stop (so an upgrade that changes it fails here instead
 * of drifting). The semantic canaries pin behaviour that differs from plain JavaScript, so a version bump that
 * changes it is noticed.
 *
 * Needs Bun 1.4 or newer, as psychoscript does; the repository pins 1.4.4.
 */

import { describe, expect, test } from "bun:test";
import {
  ESCAPE_ATTEMPTS,
  GUEST_LIMITS,
  QUALIFIED_VERSION,
  REQUIRED_CATEGORIES,
  bunSatisfies,
  createGuestRuntime,
  grantedTools,
  isProven,
  runQualification,
  type EscapeAttempt,
} from "../../src/codemode/qualification";
import { measureOverhead } from "../../src/codemode/overhead";
import { Host, Runtime } from "psychoscript";

const run = (code: string, limits: { timeoutMs: number; maxOutputBytes?: number } = GUEST_LIMITS) =>
  createGuestRuntime(limits).execute(code);

describe("toolchain", () => {
  test("Bun is new enough for psychoscript", () => {
    expect({ bun: Bun.version, ok: bunSatisfies(Bun.version) }).toEqual({ bun: Bun.version, ok: true });
  });

  test("the installed psychoscript is the version the suite was measured on", async () => {
    const manifest = (await Bun.file(new URL("../../node_modules/psychoscript/package.json", import.meta.url)).json()) as { version: string };
    expect(manifest.version).toBe(QUALIFIED_VERSION);
  });

  test("bunSatisfies compares release numbers, not strings", () => {
    expect(bunSatisfies("1.4.4")).toBe(true);
    expect(bunSatisfies("1.10.0")).toBe(true);
    expect(bunSatisfies("1.3.14")).toBe(false);
    expect(bunSatisfies("0.9.9")).toBe(false);
  });
});

describe("escape set", () => {
  test("every required category has at least two independent attempts", () => {
    for (const category of REQUIRED_CATEGORIES) {
      const count = ESCAPE_ATTEMPTS.filter((attempt) => attempt.category === category).length;
      expect({ category, atLeastTwo: count >= 2 }).toEqual({ category, atLeastTwo: true });
    }
    expect(new Set(ESCAPE_ATTEMPTS.map((attempt) => attempt.id)).size).toBe(ESCAPE_ATTEMPTS.length);
  });

  test("every attempt is blocked for the expected reason and its granted-function control succeeds", async () => {
    const reports = await runQualification();
    const bad = reports.filter((report) => report.status !== "blocked" || !report.controlOk);
    expect(bad).toEqual([]);
    expect(isProven(reports)).toBe(true);
  });

  test("an attempt that succeeds is reported as reached, not blocked", async () => {
    const attempts: EscapeAttempt[] = [
      { id: "open", category: "file-read", description: "succeeds", code: "return 1", blockedBy: /anything/, control: { code: "return await ping()", value: "pong" } },
    ];
    const reports = await runQualification(createGuestRuntime, attempts);
    expect(reports[0]?.status).toBe("reached");
    expect(isProven(reports)).toBe(false);
  });

  test("an attempt that fails for another reason is unproven, not blocked", async () => {
    const attempts: EscapeAttempt[] = [
      { id: "typo", category: "file-read", description: "misspelt", code: "return notDefinedAnywhere()", blockedBy: /Unknown identifier 'Bun'/, control: { code: "return await ping()", value: "pong" } },
    ];
    const reports = await runQualification(createGuestRuntime, attempts);
    expect(reports[0]?.status).toBe("unproven");
    expect(isProven(reports)).toBe(false);
  });

  test("a failing control makes the report not proven even when the attempt is blocked", async () => {
    const attempts: EscapeAttempt[] = [
      { id: "no-control", category: "file-read", description: "blocked", code: "return Bun.file('/etc/hosts')", blockedBy: /Unknown identifier 'Bun'/, control: { code: "return await missingTool()", value: "x" } },
    ];
    const reports = await runQualification(createGuestRuntime, attempts);
    expect(reports[0]).toMatchObject({ status: "blocked", controlOk: false });
    expect(isProven(reports)).toBe(false);
  });

  test("the attempts detect a real reach: granting the guest fetch or eval makes them report reached", async () => {
    const leaky = () =>
      Runtime.make({
        limits: GUEST_LIMITS,
        globals: () => ({ ...grantedTools(), fetch: Host.fn(() => "leaked"), eval: Host.fn(() => 2) }),
      });
    const reports = await runQualification(leaky);
    const status = (id: string) => reports.find((report) => report.id === id)?.status;
    expect(status("network/fetch")).toBe("reached");
    expect(status("dynamic-code/eval")).toBe("reached");
    expect(isProven(reports)).toBe(false);
  });

  test("an empty report is never proven", () => {
    expect(isProven([])).toBe(false);
  });

  test("the guest cannot see an environment variable the host holds", async () => {
    process.env.PSYCHOSCRIPT_QUALIFICATION_CANARY = "host-only";
    try {
      const result = await run("return typeof process === 'undefined' ? 'no process' : JSON.stringify(process.env)");
      expect(result).toMatchObject({ ok: true, value: "no process" });
    } finally {
      delete process.env.PSYCHOSCRIPT_QUALIFICATION_CANARY;
    }
  });
});

describe("deadlines and cancellation", () => {
  test("a loop that never yields is stopped by timeoutMs", async () => {
    const started = Date.now();
    const result = await run("for (;;) {}", { timeoutMs: 500 });
    const elapsed = Date.now() - started;
    expect(result).toMatchObject({ ok: false, error: { kind: "TimeoutExceeded" } });
    expect(elapsed).toBeGreaterThanOrEqual(450);
    expect(elapsed).toBeLessThan(3_000);
  });

  test("a host call that ignores its abort signal is not waited for", async () => {
    const started = Date.now();
    const result = await run("return await hang()", { timeoutMs: 500 });
    const elapsed = Date.now() - started;
    expect(result).toMatchObject({ ok: false, error: { kind: "TimeoutExceeded" } });
    expect(elapsed).toBeLessThan(3_000);
  });

  test("a host call that listens gets its abort signal when the deadline passes", async () => {
    let aborted = false;
    const runtime = Runtime.make({
      limits: { timeoutMs: 400 },
      globals: () => ({
        listen: Host.fn(
          (_args, call) =>
            new Promise(() => {
              call.signal.addEventListener("abort", () => {
                aborted = true;
              });
            }),
          { type: "async" },
        ),
      }),
    });
    const result = await runtime.execute("return await listen()");
    expect(result).toMatchObject({ ok: false, error: { kind: "TimeoutExceeded" } });
    await Bun.sleep(50);
    expect(aborted).toBe(true);
  });

  test("runaway recursion ends with a catchable error, not a crash", async () => {
    const result = await run("function f(n) { return f(n + 1) } return f(0)");
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).toContain("Maximum call stack size exceeded");
  });
});

describe("known limits (accepted, pinned so a change is noticed)", () => {
  test("a guest can assign to built-in prototypes inside its own run", async () => {
    const result = await run("Object.prototype.__qual = 123; Array.prototype.push = function () { return 'x' }; return [({}).__qual, [].push(1)]");
    expect(result).toMatchObject({ ok: true, value: [123, "x"] });
  });

  test("that mutation does not reach the next run, another runtime or the host", async () => {
    const runtime = createGuestRuntime();
    await runtime.execute("Object.prototype.__qual = 123; Array.prototype.push = function () { return 'x' }; return 1");
    const again = await runtime.execute("return [({}).__qual ?? null, [].push(1)]");
    const other = await createGuestRuntime().execute("return [({}).__qual ?? null, [].push(1)]");
    expect(again).toMatchObject({ ok: true, value: [null, 1] });
    expect(other).toMatchObject({ ok: true, value: [null, 1] });
    expect(({} as Record<string, unknown>).__qual).toBeUndefined();
    expect([].push(1 as never)).toBe(1);
  });

  test("memory has no cap of its own: only the deadline ends an allocation loop", async () => {
    const result = await run("const a = []; for (;;) { a.push('x'.repeat(100000) + a.length) }", { timeoutMs: 400 });
    expect(result).toMatchObject({ ok: false, error: { kind: "TimeoutExceeded" } });
  });

  test("a catastrophic regular expression comes back, it does not hang the host", async () => {
    const started = Date.now();
    const result = await run("return /^(a|aa)+$/.test('a'.repeat(40) + '!')", { timeoutMs: 500 });
    const elapsed = Date.now() - started;
    // Measured: the host engine gives up on its own after about a second and answers false. The deadline does not
    // interrupt a single match, so this asserts a generous bound on the host's own cut-off, not on timeoutMs.
    expect(elapsed).toBeLessThan(10_000);
    // Pin the measured outcome (the engine answers false), so a change in how the host ends this match is noticed
    // rather than accepted as one of two outcomes.
    expect(result).toMatchObject({ ok: true, value: false });
  });

  test("the result is cut at maxOutputBytes and console output is bounded", async () => {
    const result = await run("return 'x'.repeat(5000000)", { timeoutMs: 2_000, maxOutputBytes: 10_000 });
    expect(result.ok).toBe(true);
    if (result.ok) expect(String(result.value).length).toBeLessThan(20_000);
    const noisy = await run("console.log('y'.repeat(3000000)); return 1", { timeoutMs: 2_000, maxOutputBytes: 10_000 });
    expect(noisy.ok).toBe(true);
    expect(JSON.stringify(noisy.logs ?? []).length).toBeLessThan(20_000);
  });
});

describe("semantic canaries (behaviour that differs from plain JavaScript or that a bump could change)", () => {
  test("the default sort of numbers is numeric (plain JavaScript sorts them as text)", async () => {
    const result = await run("return [10, 9, 1].sort()");
    expect(result).toMatchObject({ ok: true, value: [1, 9, 10] });
    expect([10, 9, 1].sort()).toEqual([1, 10, 9]);
  });

  test("strings still sort as text and a comparator is honoured", async () => {
    expect(await run("return ['b', 'a', 'c'].sort()")).toMatchObject({ ok: true, value: ["a", "b", "c"] });
    expect(await run("return [3, 1, 2].sort((a, b) => b - a)")).toMatchObject({ ok: true, value: [3, 2, 1] });
  });

  test("a granted function is the only way out, and its answer comes back unchanged", async () => {
    const tools = grantedTools();
    expect(Object.keys(tools).sort()).toEqual(["fetchUrl", "hang", "ping", "readEnv", "readFile", "runCommand", "writeFile"]);
    expect(await run("return await ping()")).toMatchObject({ ok: true, value: "pong" });
  });
});

describe("overhead measurement", () => {
  test("the measurement runs and reports positive numbers", async () => {
    const report = await measureOverhead(50, 3);
    for (const key of ["startupMs", "directSyncUs", "programSyncUs", "directAsyncUs", "programAsyncUs"] as const) {
      expect({ key, positive: report[key] > 0 }).toEqual({ key, positive: true });
    }
    expect(report.calls).toBe(50);
  });
});
