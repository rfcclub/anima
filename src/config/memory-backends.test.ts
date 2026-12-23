import { expect, test } from "bun:test";
import { selectMemoryBackends } from "./memory-backends";

const configuration = {
  http: {
    id: "remote-store", agentId: "fixture", source: "remote-adapter",
    tokenEnv: "FIXTURE_TOKEN", taskTokenEnv: "FIXTURE_TASK_TOKEN",
    baseUrlEnv: "FIXTURE_URL",
  },
  graph: {
    id: "graph-store", agentId: "fixture-graph",
    recallScript: "~/fixture/recall.mjs", inboxWriterScript: "~/fixture/inbox.py",
  },
};

test("memory backend capabilities preserve configured wire identifiers and paths", () => {
  expect(selectMemoryBackends({ runtimeCapabilities: { memoryBackends: configuration } })).toEqual(configuration);
});

test("explicit memory backend configuration must be complete and unambiguous", () => {
  expect(() => selectMemoryBackends({})).toThrow();
  expect(() => selectMemoryBackends({ runtimeCapabilities: { memoryBackends: { ...configuration, graph: { ...configuration.graph, id: "remote-store" } } } })).toThrow();
  expect(() => selectMemoryBackends({ runtimeCapabilities: { memoryBackends: { ...configuration, graph: { ...configuration.graph, id: "entity-store" } } } })).toThrow();
  expect(() => selectMemoryBackends({ runtimeCapabilities: { memoryBackends: { ...configuration, http: { ...configuration.http, tokenEnv: "" } } } })).toThrow();
});
