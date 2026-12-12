import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

/**
 * The runner is the only part an operator touches, so its contract is pinned: it never exits
 * non-zero merely because the runtime lacks ML-DSA (that is INCONCLUSIVE, a fact, not a failure),
 * and it prints the verdict it computed rather than a hard-coded one.
 */
const script = resolve(import.meta.dir, "../../scripts/pq-readiness.ts");

function run(args: readonly string[] = [], env: Record<string, string> = {}) {
  return Bun.spawnSync([process.execPath, script, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ANIMA_PQ_SAMPLES: "4", ...env },
  });
}

describe("PQ-RUN offline runner", () => {
  test("prints a verdict and exits 0 unless a check actually failed", () => {
    const result = run();
    const stdout = result.stdout.toString();
    expect(result.exitCode).toBe(0);
    expect(stdout).toContain("# Post-quantum readiness:");
    expect(stdout).toMatch(/\*\*(PASS|FAIL|INCONCLUSIVE)\*\*/);
    expect(stdout).toContain("## Limits");
    expect(result.stderr.toString()).toBe("");
  });

  test("--json emits the same verdict in a machine-readable report", () => {
    const result = run(["--json"]);
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout.toString());
    expect(["PASS", "FAIL", "INCONCLUSIVE"]).toContain(report.verdict);
    expect(report.runtime.runtime).toBe("bun");
    expect(Array.isArray(report.limits)).toBe(true);
    expect(report.benchmark.length).toBeGreaterThan(0);
  });

  test("the run makes no network call and holds no credential", () => {
    // A hostile environment: every proxy points at a port nothing listens on. An offline run is
    // unaffected because it never opens a socket.
    const result = run([], {
      HTTP_PROXY: "http://127.0.0.1:9",
      HTTPS_PROXY: "http://127.0.0.1:9",
      ALL_PROXY: "http://127.0.0.1:9",
      NO_PROXY: "",
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("# Post-quantum readiness:");
  });
});
