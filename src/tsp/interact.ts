import type { PanelEnvelope } from "./panel";

export interface HostState {
  currentSessionId: string;
  currentRevision: number;
  /** Capabilities the host granted to this session. */
  grants: ReadonlySet<string>;
  /** Host-owned lookup. Returns a local session route, or null when unknown or not this agent's. */
  resolveSession(agent: string, sessionId: string): string | null;
}

export type InteractionResult =
  | { ok: true; navigate: string }
  | { ok: false; reason: "session" | "revision" | "grant" | "target" };

/** A render ack only says "shown". It has no authority and changes nothing. */
export function acknowledgeRender(_panel: PanelEnvelope): { acknowledged: true } {
  return { acknowledged: true };
}

/** Check one click on an Open session button against live host state. */
export function authorizeOpenSession(panel: PanelEnvelope, nodeId: string, host: HostState): InteractionResult {
  if (panel.sessionId !== host.currentSessionId) return { ok: false, reason: "session" };
  if (panel.revision !== host.currentRevision) return { ok: false, reason: "revision" };
  if (!host.grants.has("open_session")) return { ok: false, reason: "grant" };
  const find = (n: PanelEnvelope["root"]): PanelEnvelope["root"] | undefined => {
    if (n.id === nodeId) return n;
    for (const c of n.children ?? []) {
      const hit = find(c);
      if (hit) return hit;
    }
    return undefined;
  };
  const node = find(panel.root);
  if (!node || node.kind !== "button" || node.props.action !== "open_session") return { ok: false, reason: "target" };
  const route = host.resolveSession(panel.agent, String(node.props.target));
  return route ? { ok: true, navigate: route } : { ok: false, reason: "target" };
}
