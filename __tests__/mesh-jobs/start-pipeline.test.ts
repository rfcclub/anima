import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The dispatcher link in the stall chain (rfcclub/anima#781): the loaded config's `work.reviseStallMs` is what the
 * issue dispatcher receives, so the same deadline the reconciler parks on also releases `reviseWaiting`. The two
 * other links — parsing (`config.test.ts`) and the reconciler (`runtime.test.ts`) — are covered beside this one.
 *
 * `mock.module` registrations cannot be undone in bun (`mock.restore()` restores spies only), so stubbing the heavy
 * runtime and pipeline modules here would leak into every later test file in the same process. The probe in
 * `fixtures/start-pipeline-probe.ts` installs those stubs in its own subprocess instead.
 */
describe("startMeshJobConsumer pipeline wiring", () => {
  test("forwards work.reviseStallMs to startPipeline (rfcclub/anima#781)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mesh-jobs-start-pipeline-"));
    try {
      const path = join(dir, "mesh-jobs.json");
      writeFileSync(path, JSON.stringify({
        gatewayUrl: "http://127.0.0.1:1526", heartbeatMs: 1_000, turnTimeoutMs: 1_000,
        workers: [{ agent: "finn" }],
        work: {
          enabled: true, author: "finn", authorActor: "finn-gotako[bot]", authorMeshId: "finn@anima", enqueuer: "finn",
          base: "master", reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]" }],
          reviseStallMs: 900_000,
          releaseBackoffMs: 30_000, reconcileIntervalMs: 3_600_000, perToolCallMs: 120_000,
          cloneUrl: "https://github.com/{repo}.git",
        },
      }));
      chmodSync(path, 0o600);
      const probe = join(import.meta.dir, "fixtures", "start-pipeline-probe.ts");
      const child = Bun.spawn([process.execPath, probe, path], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, NODE_ENV: "test" },
      });
      const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect({ exited: await child.exited, stderr }).toEqual({ exited: 0, stderr: "" });
      const result = JSON.parse(stdout.trim().split("\n").pop()!) as { started: Array<Record<string, unknown>> };
      expect(result.started).toHaveLength(1);
      expect(result.started[0].reviseStallMs).toBe(900_000);
      expect(result.started[0].issueDispatch).toBe(true);
      expect(result.started[0].prReviewDispatch).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("forwards prReviewDispatch: false to startPipeline when reviewOrderMode is active even if orderMode is unset (#935)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mesh-jobs-start-pipeline-"));
    try {
      const path = join(dir, "mesh-jobs.json");
      writeFileSync(path, JSON.stringify({
        gatewayUrl: "http://127.0.0.1:1526", heartbeatMs: 1_000, turnTimeoutMs: 1_000,
        workers: [{ agent: "finn" }],
        work: {
          enabled: true, author: "finn", authorActor: "finn-gotako[bot]", authorMeshId: "finn@anima", enqueuer: "finn",
          base: "master", reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]" }],
          reviewOrderMode: "active",
          reviseStallMs: 900_000,
          releaseBackoffMs: 30_000, reconcileIntervalMs: 3_600_000, perToolCallMs: 120_000,
          cloneUrl: "https://github.com/{repo}.git",
        },
      }));
      chmodSync(path, 0o600);
      const probe = join(import.meta.dir, "fixtures", "start-pipeline-probe.ts");
      const child = Bun.spawn([process.execPath, probe, path], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, NODE_ENV: "test" },
      });
      const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect({ exited: await child.exited, stderr }).toEqual({ exited: 0, stderr: "" });
      const result = JSON.parse(stdout.trim().split("\n").pop()!) as { started: Array<Record<string, unknown>> };
      expect(result.started).toHaveLength(1);
      expect(result.started[0].issueDispatch).toBe(true);
      expect(result.started[0].prReviewDispatch).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
