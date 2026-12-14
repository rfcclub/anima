import { afterAll, describe, expect, mock, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMeshJobConsumer } from "../../src/mesh-jobs/start";

/**
 * The dispatcher link in the stall chain (rfcclub/anima#781): the loaded config's `work.reviseStallMs` is what the
 * issue dispatcher receives, so the same deadline the reconciler parks on also releases `reviseWaiting`. The two
 * other links — parsing (`config.test.ts`) and the reconciler (`runtime.test.ts`) — are covered beside this one.
 */
describe("startMeshJobConsumer pipeline wiring", () => {
  afterAll(() => { mock.restore(); });

  test("forwards work.reviseStallMs to startPipeline (rfcclub/anima#781)", async () => {
    const started: Array<Record<string, unknown>> = [];
    const handler = { job: true };
    // The runtime loads heavy modules; only the parts this function reads are supplied.
    mock.module("../../src/work/production", () => ({
      createProductionWorkRuntime: async () => ({ handler, reconciler: { tick: async () => {} } }),
      defaultDenyReadRoots: () => [],
    }));
    mock.module("../../src/mesh-jobs/pipeline", () => ({
      // No pipeline config: the order scanner stays off, so the dispatcher start is the only wiring under test.
      loadPipelineConfig: () => null,
      defaultPipelineConfigPath: () => "pipeline.json",
      startPipeline: (options: Record<string, unknown>) => { started.push(options); return () => {}; },
    }));

    const dir = mkdtempSync(join(tmpdir(), "mesh-jobs-start-pipeline-"));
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
    const presence = {
      meshId: (agent: string) => `${agent}-anima-1a2b3c4d@m`,
      inbox: (agent: string) => ({ address: `${agent}-addr`, capability: `${agent}-cap` }),
    };

    const handle = startMeshJobConsumer({ configPath: path, presence, log: () => {} });
    expect(handle).not.toBeNull();
    try {
      // The work runtime is built in a detached async block; wait for that block to reach the dispatcher start.
      for (let i = 0; i < 200 && started.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
      expect(started).toHaveLength(1);
      expect(started[0].reviseStallMs).toBe(900_000);
      expect(started[0].issueDispatch).toBe(true);
    } finally {
      handle!();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
