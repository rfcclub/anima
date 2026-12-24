import { validatePanel } from "./validate";
import type { PanelEnvelope } from "./panel";

export const TSP_FRAME_TYPE = "tsp_panel";

/** Off by default until the profile is agreed. */
export function tspEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.ANIMA_TSP_PANELS === "1";
}

/** One SSE frame. Existing clients ignore frames whose type they do not know. */
export function panelFrame(panel: PanelEnvelope): string {
  return `data: ${JSON.stringify({ type: TSP_FRAME_TYPE, panel })}\n\n`;
}

export type Visible = { mode: "panel"; panel: PanelEnvelope } | { mode: "text"; text: string };

/**
 * What a consumer shows for one turn: the panel or the text, never both.
 * A capable consumer with a valid, fresh panel shows the panel only; anything else shows the text.
 */
export function chooseVisible(text: string, frame: unknown, capable: boolean, currentRevision: number): Visible {
  if (!capable || frame === undefined) return { mode: "text", text };
  const v = validatePanel(frame, { currentRevision });
  return v.ok ? { mode: "panel", panel: v.panel } : { mode: "text", text };
}
