import { readFileSync } from "node:fs";
import roster from "../../data/colony.json";

type MemoryBackends = typeof roster.runtimeCapabilities.memoryBackends;

export function selectMemoryBackends(input: unknown): MemoryBackends {
  const value = (input as { runtimeCapabilities?: { memoryBackends?: MemoryBackends } } | null)?.runtimeCapabilities?.memoryBackends;
  if (!value) throw new Error("Missing memory backend capabilities");
  const { http, graph } = value;
  if (!http || !graph || ![
    http.id, http.agentId, http.source, http.tokenEnv, http.taskTokenEnv, http.baseUrlEnv,
    graph.id, graph.agentId, graph.recallScript, graph.inboxWriterScript,
  ].every(field => typeof field === "string" && field.trim())) {
    throw new Error("Incomplete memory backend capabilities");
  }
  const ids = [http.id, graph.id];
  if (ids.some(id => !/^[a-z0-9][a-z0-9-]*$/.test(id) || ["entity-store", "custom", "module"].includes(id)) ||
      new Set(ids).size !== ids.length) {
    throw new Error("Invalid or duplicate memory backend identifier");
  }
  return value;
}

const rosterPath = process.env.IDENTITY_RUNTIME_COLONY_JSON;
export const memoryBackends = selectMemoryBackends(
  rosterPath ? JSON.parse(readFileSync(rosterPath, "utf8")) : roster,
);
