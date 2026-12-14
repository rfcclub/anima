/**
 * Subprocess harness for `start-pipeline.test.ts` (rfcclub/anima#781).
 *
 * `mock.module` registrations cannot be undone in bun (`mock.restore()` restores spies only), so mocking the heavy
 * runtime and pipeline modules in-process leaks the stub into every later test file. Run the real
 * `startMeshJobConsumer` here instead and print the options it handed to `startPipeline` as one JSON line.
 */

import { mock } from "bun:test";

const started: Array<Record<string, unknown>> = [];

// The runtime loads heavy modules and needs a database; only what the wiring reads is supplied.
mock.module("../../../src/work/production", () => ({
  createProductionWorkRuntime: async () => ({ handler: { job: true }, reconciler: { tick: async () => {} } }),
  defaultDenyReadRoots: () => [],
}));

mock.module("../../../src/mesh-jobs/pipeline", () => ({
  // No pipeline config: the order scanner stays off, so the dispatcher start is the only wiring under test.
  loadPipelineConfig: () => null,
  defaultPipelineConfigPath: () => "pipeline.json",
  startPipeline: (options: Record<string, unknown>) => {
    started.push(options);
    return () => {};
  },
}));

const { startMeshJobConsumer } = await import("../../../src/mesh-jobs/start");
const presence = {
  meshId: (agent: string) => `${agent}-anima-1a2b3c4d@m`,
  inbox: (agent: string) => ({ address: `${agent}-addr`, capability: `${agent}-cap` }),
};

const handle = startMeshJobConsumer({ configPath: process.argv[2]!, presence, log: () => {} });
try {
  // The work runtime is built in a detached async block; wait for that block to reach the dispatcher start.
  for (let i = 0; i < 500 && started.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
} finally {
  handle?.();
}
process.stdout.write(JSON.stringify({ started }) + "\n");
