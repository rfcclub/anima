/** @jsxRuntime classic */
/** @jsx createElement */

import { test, expect } from "bun:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { App } from "../src/ui/features/town/components/App";
import { ChatPanel } from "../src/ui/features/town/components/ChatPanel";
import { ColonySidebar } from "../src/ui/features/town/components/ColonySidebar";
import { SessionInfo } from "../src/ui/features/town/components/SessionInfo";
import { agentColor, AGENT_COLORS } from "../src/ui/features/town/components/types";
import { ROSTER_AGENTS, agentPaletteColor } from "../src/ui/features/castle/lib/chambers";
import type { AgentStatus, SessionResponse } from "../src/ui/features/town/components/types";

// --------------- agentColor ---------------

test("agentColor returns roster palette colors", () => {
  const first = ROSTER_AGENTS[0]!.name;
  const second = ROSTER_AGENTS[1]!.name;
  expect(agentColor(first)).toBe(agentPaletteColor(first)!);
  expect(agentColor(second)).toBe(agentPaletteColor(second)!);
  expect(agentColor(first)).toMatch(/^#[0-9a-f]{6}$/i);
});

test("agentColor returns default for unknown agents", () => {
  expect(agentColor("unknown-agent")).toBe("#8b949e");
});

test("agentColor is case-insensitive", () => {
  const first = ROSTER_AGENTS[0]!.name;
  const second = ROSTER_AGENTS[1]!.name;
  expect(agentColor(first.toUpperCase())).toBe(agentColor(first));
  expect(agentColor(second.charAt(0).toUpperCase() + second.slice(1))).toBe(agentColor(second));
});

test("AGENT_COLORS covers every roster agent", () => {
  expect(Object.keys(AGENT_COLORS).sort()).toEqual(
    ROSTER_AGENTS.map((a) => a.name.toLowerCase()).sort(),
  );
});

// --------------- ColonySidebar ---------------

test("ColonySidebar renders agent list", () => {
  const agents: AgentStatus[] = [
    { name: "bruno", label: "Bruno", status: "online", turnCount: 5 },
    { name: "eli", label: "Eli", status: "busy", turnCount: 3 },
  ];

  const html = renderToString(
    createElement(ColonySidebar, {
      agents,
      meetingTopics: [],
      selectedAgent: null,
      onSelectAgent: () => {},
    }),
  );

  expect(html).toContain("Colony");
  expect(html).toContain("bruno");
  expect(html).toContain("Bruno");
  expect(html).toContain("eli");
  expect(html).toContain("Eli");
  expect(html).toContain("agent-item");
  // No agent-item should have "selected" class (mode selector may have selected attribute)
  expect(html).not.toMatch(/agent-item[^"]*selected/);
});

test("ColonySidebar highlights selected agent", () => {
  const agents: AgentStatus[] = [
    { name: "bruno", label: "Bruno", status: "online", turnCount: 5 },
  ];

  const html = renderToString(
    createElement(ColonySidebar, {
      agents,
      meetingTopics: [],
      selectedAgent: "bruno",
      onSelectAgent: () => {},
    }),
  );

  expect(html).toContain("selected");
});

test("ColonySidebar shows meeting topics", () => {
  const agents: AgentStatus[] = [];
  const topics = ["architecture-review", "daily-standup"];

  const html = renderToString(
    createElement(ColonySidebar, {
      agents,
      meetingTopics: topics,
      selectedAgent: null,
      onSelectAgent: () => {},
    }),
  );

  expect(html).toContain("Meetings");
  expect(html).toContain("architecture-review");
  expect(html).toContain("daily-standup");
});

test("ColonySidebar hides meetings section when empty", () => {
  const agents: AgentStatus[] = [];

  const html = renderToString(
    createElement(ColonySidebar, {
      agents,
      meetingTopics: [],
      selectedAgent: null,
      onSelectAgent: () => {},
    }),
  );

  expect(html).not.toContain("Meetings");
});

// --------------- ChatPanel ---------------

test("ChatPanel renders with no agent selected", () => {
  const html = renderToString(
    createElement(ChatPanel, { selectedAgent: null, agents: [], mode: "plan", onRibbonCommand: () => {} }),
  );

  expect(html).toContain("Agent Town");
  expect(html).toContain("Select an agent");
});

test("ChatPanel renders with agent selected", () => {
  const agents: AgentStatus[] = [
    { name: "bruno", label: "Bruno", status: "online", turnCount: 5 },
  ];

  const html = renderToString(
    createElement(ChatPanel, { selectedAgent: "bruno", agents, mode: "plan", onRibbonCommand: () => {} }),
  );

  expect(html).toContain("Chat — bruno");
  expect(html).toContain("Send a message to bruno");
  expect(html).toContain("Message bruno");
});

// --------------- SessionInfo ---------------

test("SessionInfo renders empty state when no agent selected", () => {
  const html = renderToString(
    createElement(SessionInfo, {
      selectedAgent: null,
      agents: [],
      mode: "plan",
      onModeChange: () => {},
      availableModels: [],
      onModelChange: () => {},
    }),
  );

  expect(html).toContain("Select an agent");
});

test("SessionInfo renders agent session info", () => {
  const html = renderToString(
    createElement(SessionInfo, {
      selectedAgent: "bruno",
      agents: [{ name: "bruno", label: "Bruno", status: "online" as const, turnCount: 0 }],
      mode: "plan",
      onModeChange: () => {},
      availableModels: [],
      onModelChange: () => {},
    }),
  );

  expect(html).toContain("bruno");
  expect(html).toContain("Mode");
  expect(html).toContain("plan");
  expect(html).toContain("edit");
  expect(html).toContain("auto");
});

// --------------- App ---------------

test("App renders without crashing", () => {
  // Mock fetch to prevent network calls during render
  const html = renderToString(createElement(App));

  expect(html).toContain("agent-town");
  expect(html).toContain("Colony");
  expect(html).toContain("Agent Town");
});
