import { describe, expect, test } from "bun:test";
import { checkFullSuite } from "../../src/tools/policy-enforcer";
import { createRemoteSuite, formatRemoteSuite, type RemoteRunner, type RemoteSuiteConfig } from "../../src/work/remote-suite";

const config: RemoteSuiteConfig = { command: ["fake-runner", "{commit}"], timeoutMs: 1000 };
const COMMIT = "abcdef1234567";
const suite = (runner: RemoteRunner, cfg: RemoteSuiteConfig | null = config, maxWaiting?: number) =>
  createRemoteSuite({ config: cfg, runner, maxWaiting });

describe("checkFullSuite", () => {
  const check = (command: string) => checkFullSuite({ tool: "bash", args: { command } });
  test("refuses a full-suite command and says what to do", () => {
    for (const c of ["bun test", "bun run test", "bun test --timeout 5000", "cd x && bun test", "npm test", "bash -c 'bun test'", "bun test ."]) {
      const d = check(c);
      expect(d.allowed).toBe(false);
      if (!d.allowed) {
        expect(d.rule).toBe("full-suite");
        expect(d.reason).toContain("full_suite");
      }
    }
  });
  test("allows targeted commands", () => {
    for (const c of ["bun test __tests__/work/tools.test.ts", "bun test __tests__/work", "bun test --timeout 5000 a.test.ts", "bun run typecheck", "echo bun test", "bun test -t name x.test.ts"]) {
      expect(check(c)).toEqual({ allowed: true });
    }
  });
});

describe("remote suite", () => {
  test("pass", async () => {
    const seen: string[][] = [];
    const r = await suite(async (argv) => { seen.push(argv); return { exitCode: 0, output: " 10 pass\n 0 fail", timedOut: false }; }).run(COMMIT);
    expect(r).toEqual({ kind: "pass" });
    expect(seen[0]).toEqual(["fake-runner", COMMIT]);
    expect(formatRemoteSuite(r).startsWith("PASS")).toBe(true);
  });

  test("fail lists the failing tests", async () => {
    const r = await suite(async () => ({ exitCode: 1, output: "(fail) a > b [2.00ms]\n(fail) c\n", timedOut: false })).run(COMMIT);
    expect(r.kind).toBe("fail");
    if (r.kind === "fail") expect(r.failing).toEqual(["a > b", "c"]);
    expect(formatRemoteSuite(r)).toContain("- a > b");
  });

  test("exit 0 with a failing line is not a pass", async () => {
    const r = await suite(async () => ({ exitCode: 0, output: "(fail) x\n", timedOut: false })).run(COMMIT);
    expect(r.kind).toBe("fail");
  });

  test("timeout", async () => {
    const r = await suite(async () => ({ exitCode: null, output: "", timedOut: true })).run(COMMIT);
    expect(r.kind).toBe("timeout");
    expect(formatRemoteSuite(r).startsWith("PASS")).toBe(false);
  });

  test("unavailable: runner throws or exits 255", async () => {
    const thrown = await suite(async () => { throw new Error("host secret-name unreachable"); }).run(COMMIT);
    expect(thrown.kind).toBe("unavailable");
    expect(JSON.stringify(thrown)).not.toContain("secret-name");
    const code = await suite(async () => ({ exitCode: 255, output: "", timedOut: false })).run(COMMIT);
    expect(code.kind).toBe("unavailable");
  });

  test("not configured and bad commit never run the runner", async () => {
    let calls = 0;
    const runner: RemoteRunner = async () => { calls++; return { exitCode: 0, output: "", timedOut: false }; };
    const none = await suite(runner, null).run(COMMIT);
    expect(none.kind).toBe("not-configured");
    expect(formatRemoteSuite(none)).toContain("CI");
    expect((await suite(runner).run("a; rm -rf x")).kind).toBe("invalid-commit");
    expect(calls).toBe(0);
  });

  test("runs are serialized and the queue is bounded", async () => {
    let active = 0;
    let maxActive = 0;
    const releases: Array<() => void> = [];
    const runner: RemoteRunner = async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((r) => releases.push(r));
      active--;
      return { exitCode: 0, output: "", timedOut: false };
    };
    const s = suite(runner);
    const first = s.run(COMMIT);
    const second = s.run(COMMIT);
    const third = await s.run(COMMIT);
    expect(third.kind).toBe("busy");
    await Promise.resolve();
    releases.shift()!();
    expect((await first).kind).toBe("pass");
    await new Promise((r) => setTimeout(r, 0));
    releases.shift()!();
    expect((await second).kind).toBe("pass");
    expect(maxActive).toBe(1);
  });
});
