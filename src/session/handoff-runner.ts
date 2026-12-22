import type { AgentSession } from "../agents/session";
import type { LoadedAgent } from "../agents/loader";
import { AgentLoader } from "../agents/loader";
import type { SessionStore } from "../memory/session-store";
import type { Provider } from "../providers/interface";
import { createHandoffTurn, type CreateHandoffTurnOptions, type HandoffTurn } from "./handoff-turn";

export interface HandoffRunnerOptions {
  sessionStore: SessionStore;
  roomsDir: string;
  /** Resolve the provider the same way the agent's talk path does. */
  resolveProvider: (roomDir: string) => Promise<Provider>;
  /** Build the session that runs the single handoff turn (same shape as the talk path's). */
  createSession: (provider: Provider) => Pick<AgentSession, "run">;
  loadAgent?: (agent: string) => Promise<LoadedAgent>;
}

/** How many of the session's own turns the handoff turn gets as context. */
const HANDOFF_HISTORY_TURNS = 40;

/** Shared multi-session transcript-slice budget in UTF-16 code units, not model tokens. */
const HANDOFF_TRANSCRIPT_CODE_UNIT_BUDGET = 60_000;

/**
 * The handoff turn the post-consolidation reset runs before it ends an idle session (#669): one turn,
 * with the agent's own tools, asked to write `HANDOFF.md`. Running it in the session that is about to
 * end is the point — the agent summarizes the conversation it is losing.
 */
export function createSessionHandoffTurn(options: HandoffRunnerOptions): HandoffTurn {
  const loader = new AgentLoader({ roomsDir: options.roomsDir });
  const loadAgent = options.loadAgent ?? ((agent: string) => loader.load(agent));

  const runTurn: CreateHandoffTurnOptions["runTurn"] = async (agent, sessionId, message, batch) => {
    const provider = await options.resolveProvider(agent.roomDir);
    const sessions = batch?.sessions ?? [];
    const sources = batch?.sources ?? sessions.map((session) => ({ session, store: options.sessionStore }));
    const primaryStore = sources.find((source) => source.session.id === sessionId)?.store ?? options.sessionStore;
    const turns = primaryStore.getTurns(sessionId).slice(-HANDOFF_HISTORY_TURNS);
    // Divide the code-unit cap equally so one conversation cannot remove another.
    // JavaScript string slicing uses UTF-16 code units, not provider tokens.
    // Preserve the single-session shape.
    const priorMessages = sessions.length <= 1
      ? turns.map((turn) => ({ role: turn.role, content: turn.content }))
      : sources.map(({ session: entry, store }) => {
        const transcript = store.getTurns(entry.id).slice(-HANDOFF_HISTORY_TURNS)
          .map((turn) => `${turn.role}: ${turn.content}`).join("\n");
        const codeUnitBudget = Math.max(0, Math.floor(HANDOFF_TRANSCRIPT_CODE_UNIT_BUDGET / sessions.length) - 200);
        return { role: "user" as const, content: `[Prior session ${entry.channel} ${entry.id}; transcript follows]\n${codeUnitBudget ? transcript.slice(-codeUnitBudget) : ""}` };
      });
    const session = options.createSession(provider);
    return session.run({
      agent,
      message,
      mode: "edit",
      sessionId,
      memoryAdapter: agent.memoryAdapter,
      memoryStore: agent.memoryStore,
      sessionStore: primaryStore,
      priorMessages,
    });
  };

  return createHandoffTurn({ loadAgent, runTurn });
}
