import type { LoadedAgent } from "../agents/loader";
import type { SessionRecord, SessionStore } from "../memory/session-store";
import { unlink } from "node:fs/promises";
import { archiveHandoff, HANDOFF_PROMPT, pruneHandoffArchive, readHandoffBytes } from "./handoff";

/** Each session must be read from the database that owns it. */
export interface HandoffBatch {
  sessions: SessionRecord[];
  sources?: Array<{ session: SessionRecord; store: SessionStore }>;
}

/** One turn in which the agent writes its own handoff before its session is reset (#669). */
export type HandoffTurn = (agent: string, session: SessionRecord, batch?: HandoffBatch) => Promise<boolean>;

export interface CreateHandoffTurnOptions {
  loadAgent: (agent: string) => Promise<LoadedAgent>;
  /** Runs one turn with the agent's own tools; the message is the handoff prompt. */
  runTurn: (agent: LoadedAgent, sessionId: string, message: string, batch?: HandoffBatch) => Promise<unknown>;
  now?: () => Date;
}

/**
 * Build the handoff turn the reset runs before ending an idle session: the agent gets one turn to write
 * `HANDOFF.md`, and the version it replaces is archived. Returns true when the room holds a handoff
 * afterwards, false when the agent wrote nothing (the reset ends the session either way).
 */
export function createHandoffTurn(options: CreateHandoffTurnOptions): HandoffTurn {
  const now = options.now ?? (() => new Date());
  return async (agentName: string, session: SessionRecord, batch?: HandoffBatch): Promise<boolean> => {
    const agent = await options.loadAgent(agentName);
    const previous = await readHandoffBytes(agent.roomDir);
    // The agent writes the live file directly. Save the prior bytes before giving it control.
    const snapshot = previous !== undefined ? await archiveHandoff(agent.roomDir, previous, now()) : undefined;
    try {
      await options.runTurn(agent, session.id, HANDOFF_PROMPT, batch);
      const written = await readHandoffBytes(agent.roomDir);
      // An unchanged note needs no duplicate; only remove the snapshot this turn created.
      if (snapshot && written && previous && written.equals(previous)) await unlink(snapshot);
      return Boolean(written?.toString("utf8").trim());
    } finally {
      // A failed or interrupted turn leaves its snapshot in place.
      if (snapshot) await pruneHandoffArchive(agent.roomDir);
    }
  };
}
