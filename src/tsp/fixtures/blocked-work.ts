import type { BlockedWorkFixture } from "../panel";

/** Synthetic, authorized fixture. Includes one item of another agent that must never surface. */
export const blockedWorkFixture: BlockedWorkFixture = {
  agent: "agent-a",
  sessionId: "sess-1",
  revision: 3,
  items: [
    { id: "w1", agent: "agent-a", title: "Migrate config loader", blockedBy: "review on PR 10", sessionId: "sess-w1" },
    { id: "w2", agent: "agent-a", title: "Add retry budget", blockedBy: "missing test data", sessionId: "sess-w2" },
    { id: "w3", agent: "agent-b", title: "Secret other-agent task", blockedBy: "private reason", sessionId: "sess-w3" },
  ],
};
