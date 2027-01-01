// Gate-mode mesh sessions: run the whole request and answer its sender.
import type { MeshSource } from "./activation-store";
import type { MeshFailureInput, MeshSessionInput } from "./mesh-activation-runtime";
import type { ChannelHandler } from "../channels/types";

export const NO_ANSWER = "(the agent finished without an answer)";
/** Sent when a turn ended with no text, so the model writes the answer it owes. */
export const ANSWER_NUDGE = "[mesh] Your last turn ended without any text. Reply to the request above now, in plain text. Tools are off for this turn, because the first turn may already have acted and its tool calls are not in your history.";
/** Sent to the requester when the retry is also empty. The reason for each turn is in the agent log. */
/** Sent when the first turn used tools and ended with no text: a retry could not see what the tools read. */
export const NO_ANSWER_AFTER_TOOLS = `${NO_ANSWER}: the turn used tools and ended with no text. No retry was made, because a retry cannot see what the tools returned. The finish reason is in the agent log.`;
export const NO_ANSWER_AFTER_RETRY = `${NO_ANSWER} after one retry: both turns returned no text and no error. The finish reason of each turn is in the agent log.`;

/** A finished turn. `finishReason` is set only when the provider's wire reports one. */
export interface MeshTurnResult {
  text: string;
  finishReason?: string;
  toolCallCount?: number;
  outputTokens?: number;
}

/** The agent's side of one A2A conversation. Mesh forwards `replied` to the sender. */
export interface MeshConversationPort {
  /** True once the conversation has a `replied` event. */
  answered(conversationId: string): Promise<boolean>;
  /**
   * Reports only the steps still missing (`visible`, then `replied` with `content`). "already" when the
   * conversation was answered before, "fenced" when `fence` was aborted before `replied` could be sent.
   */
  finish(conversationId: string, content: string, fence: AbortSignal): Promise<"replied" | "already" | "fenced">;
}

export interface MeshSessionHandlerDeps {
  runTurn(agentId: string, message: string, channelId: string, signal: AbortSignal, options?: { disableTools?: boolean }): Promise<string | MeshTurnResult>;
  /** The agent's own conversations: each agent answers with its own registration credential. */
  conversation(agentId: string): MeshConversationPort;
  markReplied(agentId: string, sourceRef: string): void;
  /** False when the agent's room cannot post on GitHub (no `anima_github`). Absent: the notice is never added. */
  canPostOnGithub?(agentId: string): Promise<boolean> | boolean;
  log?(level: "info" | "warn", message: string, fields: Record<string, unknown>): void;
}

/** The shared adapter used by the server and the cancellation integration test. */
export function createMeshChannelTurn(channels: ReadonlyMap<string, ChannelHandler>): MeshSessionHandlerDeps["runTurn"] {
  return async (agentId, message, channelId, signal, options) => {
    const channel = channels.get(agentId);
    if (!channel) throw new Error(`no mesh session channel for ${agentId}`);
    const { text, finishReason, toolCallCount, outputTokens } = await channel.handleMessage({ agentName: agentId, message, channelId, signal, ...(options?.disableTools ? { disableTools: true } : {}) });
    return { text, ...(finishReason ? { finishReason } : {}), ...(toolCallCount !== undefined ? { toolCallCount } : {}), ...(outputTokens !== undefined ? { outputTokens } : {}) };
  };
}

/** Only requests that came through the A2A inbox have a conversation to answer; legacy `mesh:` rows have none. */
function conversationOf(source: MeshSource | undefined): string | null {
  return source && source.sourceRef.startsWith("a2a:") && source.threadId ? source.threadId : null;
}

const asResult = (turn: string | MeshTurnResult): MeshTurnResult => typeof turn === "string" ? { text: turn } : turn;
/** Log fields that say why a turn ended; a field the turn did not report is left out. */
const endFields = ({ finishReason, toolCallCount, outputTokens }: MeshTurnResult) => ({
  ...(finishReason ? { finishReason } : {}),
  ...(toolCallCount !== undefined ? { toolCallCount } : {}),
  ...(outputTokens !== undefined ? { outputTokens } : {}),
});

/** True when the text is only tool calls written out as text, which is markup and not an answer. */
export function isToolCallMarkup(text: string): boolean {
  const rest = text
    .replace(/<(tool_call|tool_use|function_calls|function_call|invoke|antml:function_calls|antml:invoke)\b[\s\S]*?<\/\1>/gi, "")
    .replace(/<(tool_call|tool_use|function_calls|function_call|invoke|antml:function_calls|antml:invoke)\b[\s\S]*$/i, "")
    .replace(/<\/?(tool_call|tool_use|function_calls|function_call|invoke|parameter)\b[^>]*>/gi, "")
    .trim();
  return text.trim().length > 0 && rest.length === 0;
}

/** Put at the start of a review request's turn when the room has no `anima_github`: `gh` in the shell is read-only. */
export const CANNOT_POST_NOTICE = [
  "[mesh] You cannot post on GitHub in this session: your room has no anima_github tool, and gh in the shell is read-only.",
  "Do not look for another way to post. Start your answer with \"cannot post on GitHub\", then give the full verdict so the requester can post it:",
  "the review event (APPROVE, REQUEST_CHANGES or COMMENT), the review body, and every inline comment with its file path and line.",
  "If you run out of tool calls, still return what you have and say it is incomplete.",
].join("\n");

/** True when a request asks for a pull request review. */
export function isReviewRequest(source: Pick<MeshSource, "subject" | "content">): boolean {
  return /\breview(s|ed|ing)?\b/i.test(`${source.subject ?? ""}\n${source.content}`);
}

/** The turn context for a mesh request: the request, and the notice when it is a review the room cannot post. */
export function buildMeshTurnContext(source: MeshSource, canPost: boolean): string {
  const request = formatMeshRequest(source);
  return !canPost && isReviewRequest(source) ? `${CANNOT_POST_NOTICE}\n\n${request}` : request;
}

const NEVER = new AbortController().signal;

/** Same text the non-gate path hands an agent. */
export function formatMeshRequest(source: MeshSource): string {
  return `[mesh from ${source.fromId}] ${source.subject ? `[${source.subject}] ` : ""}${source.content}`;
}

export function createMeshSessionHandlers(deps: MeshSessionHandlerDeps) {
  // One finisher per request: an answer still being reported and the final-failure notice never interleave.
  const finishing = new Map<string, Promise<unknown>>();
  const serialized = <T>(sourceRef: string, work: () => Promise<T>): Promise<T> => {
    const previous = finishing.get(sourceRef) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(work);
    finishing.set(sourceRef, current);
    void current.catch(() => {}).finally(() => { if (finishing.get(sourceRef) === current) finishing.delete(sourceRef); });
    return current;
  };

  return {
    async executeSession({ candidate, grant, source, signal }: MeshSessionInput): Promise<string> {
      const { agentId, sourceRef } = candidate;
      if (source?.repliedAt) return `mesh-session:${sourceRef}:replayed`;
      const conversationId = conversationOf(source);
      // Mesh may hold the answer even when this store does not (a crash after replied, before markReplied).
      if (conversationId && await deps.conversation(agentId).answered(conversationId)) {
        deps.markReplied(agentId, sourceRef);
        return `mesh-session:${sourceRef}:replayed`;
      }
      if (signal.aborted) return `mesh-session:${sourceRef}:late`;
      const canPost = deps.canPostOnGithub ? await deps.canPostOnGithub(agentId) : true;
      const request = source ? buildMeshTurnContext(source, canPost) : candidate.summary;
      const channelId = `mesh:${grant.leaseId}`;
      const first = asResult(await deps.runTurn(agentId, request, channelId, signal));
      let text = first.text;
      if (signal.aborted) return `mesh-session:${sourceRef}:late`;
      let retried = false;
      // The first turn may already have answered with mesh_send: then a second turn would contradict it.
      if (conversationId && text.trim().length === 0 && await deps.conversation(agentId).answered(conversationId)) {
        deps.markReplied(agentId, sourceRef);
        return `mesh-session:${sourceRef}:answered`;
      }
      // The retry is one fixed extra turn under the same grant and lease. The lease reserves and settles
      // one budget unit, so an empty first turn makes that unit cover two provider turns. The retry adds no
      // budget state of its own, so no gdp-wired law is added; the budget accounting is unchanged.
      const usedTools = (first.toolCallCount ?? 0) > 0;
      if (text.trim().length === 0 && usedTools) {
        deps.log?.("warn", "mesh turn used tools and ended with no text; no retry", { agent: agentId, sourceRef, ...endFields(first) });
      } else if (text.trim().length === 0) {
        retried = true;
        deps.log?.("warn", "mesh turn ended with no text; asking once for the answer", { agent: agentId, sourceRef, ...endFields(first) });
        const second = asResult(await deps.runTurn(agentId, ANSWER_NUDGE, channelId, signal, { disableTools: true }));
        text = isToolCallMarkup(second.text) ? "" : second.text;
        if (signal.aborted) return `mesh-session:${sourceRef}:late`;
        if (text.trim().length === 0) deps.log?.("warn", "mesh turn ended with no text after one retry", { agent: agentId, sourceRef, ...endFields(second) });
      }
      if (conversationId) {
        const outcome = await serialized(sourceRef, () => deps.conversation(agentId).finish(conversationId, text.trim().length > 0 ? text : retried ? NO_ANSWER_AFTER_RETRY : usedTools ? NO_ANSWER_AFTER_TOOLS : NO_ANSWER, signal));
        if (outcome === "fenced") return `mesh-session:${sourceRef}:late`;
        deps.markReplied(agentId, sourceRef);
      }
      return `mesh-session:${sourceRef}:${text.length}`;
    },

    async onFailed({ candidate, source, error, attempts, final, timedOut }: MeshFailureInput): Promise<void> {
      const conversationId = conversationOf(source);
      if (!final || !source || !conversationId) return;
      const reason = timedOut
        ? `timed out (${error instanceof Error ? error.message : String(error)})`
        : error instanceof Error ? error.message : String(error);
      const request = source.subject || source.content.slice(0, 120) || candidate.summary;
      const content = `Request "${request}" failed after ${attempts} attempt${attempts === 1 ? "" : "s"}: ${reason}`;
      // finish() re-reads the conversation: when a late answer already committed, the notice is not sent.
      await serialized(source.sourceRef, () => deps.conversation(candidate.agentId).finish(conversationId, content, NEVER));
      deps.markReplied(candidate.agentId, source.sourceRef);
    },
  };
}
