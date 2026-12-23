import { expect, test } from "bun:test";
import { extractAgentId, requireMemory, sharedDbPath, settings } from "../src/session-routing";

test("Session routing", () => {
  expect(extractAgentId(undefined)).toBe(settings.agentId);
  expect(extractAgentId("agent:room-1:0")).toBe("room-1");
  expect(sharedDbPath({ [settings.dbEnv]: "/fixture" })).toBe("/fixture");
  expect(requireMemory("room-1", key => ({ memory: key }))).toBe("room-1");
});

test("Missing store", () => {
  expect(() => requireMemory("room-2", key => key === settings.agentId ? { memory: 1 } : null)).toThrow();
});

test("Roster overrides session defaults and rejects incomplete configuration", async () => {
  const { pluginSettings } = await import("../src/session-routing");
  const custom = { ...settings, agentId: "fixture-room" };
  expect(pluginSettings({runtimeCapabilities:{sharedPlugin:custom}}).agentId).toBe("fixture-room");
  expect(() => pluginSettings({})).toThrow();
  expect(() => pluginSettings({runtimeCapabilities:{sharedPlugin:{...custom,dbPath:[".."]}}})).toThrow();
});
