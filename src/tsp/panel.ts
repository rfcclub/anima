import { LIMITS, TSP_PROFILE_ID, type WireNode } from "./profile";

/** One blocked work item, already authorized for `agent` by the host. */
export interface BlockedItem {
  id: string;
  agent: string;
  title: string;
  blockedBy: string;
  sessionId: string;
}

export interface BlockedWorkFixture {
  agent: string;
  sessionId: string;
  revision: number;
  items: BlockedItem[];
}

export interface PanelEnvelope {
  profile: typeof TSP_PROFILE_ID;
  agent: string;
  sessionId: string;
  revision: number;
  /** The same facts as the panel, as plain text. Always present. */
  fallbackText: string;
  root: WireNode;
}

const clip = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, LIMITS.maxString);
const MAX_ROWS = 5;

/** Items this agent may show: other agents' items never enter the panel or the text. */
export function visibleItems(f: BlockedWorkFixture): BlockedItem[] {
  return f.items.filter((i) => i.agent === f.agent);
}

/** Meaningful text summary. This is the single visible fallback for clients without panels. */
export function summarizeBlocked(f: BlockedWorkFixture): string {
  const items = visibleItems(f);
  if (items.length === 0) return "No blocked work.";
  const lines = items.slice(0, MAX_ROWS).map((i) => `- ${clip(i.title)} (blocked by ${clip(i.blockedBy)})`);
  const more = items.length > MAX_ROWS ? `\n...and ${items.length - MAX_ROWS} more.` : "";
  return `${items.length} blocked:\n${lines.join("\n")}${more}`;
}

/** Build the panel and its text from one fixture. */
export function buildBlockedWorkPanel(f: BlockedWorkFixture): PanelEnvelope {
  const items = visibleItems(f).slice(0, MAX_ROWS);
  const rows: WireNode[] = items.map((i, n): WireNode => ({
    id: `item.${n}`,
    kind: "row",
    props: { justify: "between" },
    children: [
      { id: `item.${n}.text`, kind: "text", props: { text: `${clip(i.title)} (blocked by ${clip(i.blockedBy)})` } },
      { id: `item.${n}.open`, kind: "button", props: { label: "Open session", variant: "quiet", action: "open_session", target: i.sessionId } },
    ],
  }));
  const root: WireNode = {
    id: "blocked",
    kind: "card",
    props: { title: "Blocked work", tone: items.length ? "warn" : "ok" },
    children: [{ id: "blocked.list", kind: "list", props: { max: MAX_ROWS }, children: rows }],
  };
  return {
    profile: TSP_PROFILE_ID,
    agent: f.agent,
    sessionId: f.sessionId,
    revision: f.revision,
    fallbackText: summarizeBlocked(f),
    root,
  };
}
