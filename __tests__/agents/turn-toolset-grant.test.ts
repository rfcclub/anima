import { expect, test } from "bun:test";
import type { LoadedAgent } from "../../src/agents/loader";
import { ToolSurfaceStore } from "../../src/agents/tool-surface";
import { buildTurnToolset } from "../../src/agents/turn-toolset-builder";

const agent = {
  name: "grant",
  label: "Grant",
  roomDir: "/room",
  soulPath: "SOUL.md",
  geneContent: "Core.",
  soulContent: "Soul.",
  sessionContextFiles: [],
  additionalContent: [],
  config: {
    identity: { name: "grant", label: "Grant" },
    provider: { type: "mock", model: "mock-1" },
    policy: { allowedRoots: ["/room"], readOnlyRoots: [], allowedTools: ["read_file", "write_file", "bash", "grep"] },
    session: { defaultMode: "plan", autoModeOptIn: false, compactThreshold: 60_000 },
    boot: { gene: "SOUL.md", soul: "SOUL.md", sessionContext: [] },
  },
} as unknown as LoadedAgent;

test("tools stays the full grant set while surface.tools is the narrowed model view", async () => {
  const mcp = () => ({ start: async () => {}, stop: async () => {}, getTools: () => [], callTool: async () => "" });
  const full = await buildTurnToolset({ agent, message: "hi" }, mcp);
  const narrowed = await buildTurnToolset({
    agent,
    message: "hi",
    toolSurface: { store: new ToolSurfaceStore(), mode: "sticky", scope: { agent: "grant", room: "r", session: "s" }, limit: 1 },
  }, mcp);
  expect(narrowed.surface!.tools.length).toBeLessThan(full.tools.length);
  expect(narrowed.tools.map((t) => t.name)).toEqual(full.tools.map((t) => t.name));
});
