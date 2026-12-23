import colonyData from "../../../../../data/colony.json";
import { MAP_HEIGHT, MAP_WIDTH } from "./map-geometry";
import type { MapSprite } from "./map-sprites";

export interface RosterRole {
  role?: string;
  title?: string;
  primary?: boolean;
}

/**
 * Roster agent entry read from `data/colony.json`.
 *
 * Optional UI fields supported on `colony.json` `agents[]` entries:
 * - `wing?: "west" | "east"` — explicit castle wing assignment
 * - `chamberLabel?: string` — chamber display label (defaults to `<Name>'s Chamber`)
 * - `chamberDesc?: string` — chamber subtitle (defaults to primary role title or `"Chamber"`)
 * - `chamberIcon?: string` — chamber fallback emoji icon (defaults to `"🏠"`)
 * - `color?: string` — accent hex color (`#rrggbb`); falls back to a neutral palette slot
 */
export interface RosterAgent {
  name: string;
  wing?: "west" | "east";
  chamberLabel?: string;
  chamberDesc?: string;
  chamberIcon?: string;
  color?: string;
  primaryCompany?: string | null;
  roles?: Record<string, RosterRole | null | undefined>;
}

/** 16 anonymous WCAG-AA palette slots; every color clears >= 4.5:1 contrast with castle-ink (`#100c09`). */
export const AGENT_COLOR_PALETTE: readonly string[] = [
  "#e94560",
  "#00d2ff",
  "#3fb950",
  "#ffd700",
  "#bb86fc",
  "#f0883e",
  "#79c0ff",
  "#ff6b6b",
  "#56d4dd",
  "#ffab70",
  "#d2a8ff",
  "#7ee787",
  "#f778ba",
  "#8b949e",
  "#c9a84c",
  "#fde68a",
];

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const CARD_SIZE = 300;
const COLS = 4;
const ROWS = 2;

const cap = (id: string) => (id ? id.charAt(0).toUpperCase() + id.slice(1) : id);

function cell(index: number): { left: number; top: number } {
  const col = index % COLS;
  const row = Math.floor(index / COLS);
  const colWidth = MAP_WIDTH / COLS;
  const rowHeight = MAP_HEIGHT / ROWS;
  const centerX = colWidth * col + colWidth / 2;
  const centerY = rowHeight * row + rowHeight / 2;
  return { left: centerX - CARD_SIZE / 2, top: centerY - CARD_SIZE / 2 };
}

function primaryRoleTitle(agent: RosterAgent): string | undefined {
  if (!agent.roles) return undefined;
  if (agent.primaryCompany) {
    const title = agent.roles[agent.primaryCompany]?.title?.trim();
    if (title) return title;
  }
  const entries = Object.values(agent.roles).filter((r): r is RosterRole => Boolean(r?.title?.trim()));
  const primary = entries.find((r) => r.primary);
  return (primary ?? entries[0])?.title?.trim();
}

/** Colony roster loaded via static ES JSON import so browser bundling and Bun tests both work. */
export const ROSTER_AGENTS: readonly RosterAgent[] = (
  (colonyData.agents ?? []) as readonly RosterAgent[]
).filter((a) => typeof a?.name === "string" && a.name.trim().length > 0);

/**
 * Return an agent's valid `#rrggbb` color from `colony.json`, or its
 * deterministic palette slot if present in `ROSTER_AGENTS`, else `undefined`.
 */
export function agentPaletteColor(agentId: string): string | undefined {
  const normalized = agentId.toLowerCase();
  const index = ROSTER_AGENTS.findIndex((a) => a.name.toLowerCase() === normalized);
  if (index === -1) return undefined;
  const agent = ROSTER_AGENTS[index]!;
  if (agent.color && HEX_COLOR.test(agent.color)) return agent.color;
  return AGENT_COLOR_PALETTE[index % AGENT_COLOR_PALETTE.length];
}

/**
 * Build 4x2 wing chamber sprites on the 1920x1080 canvas from a roster list.
 *
 * If any agent defines `wing`, agents are filtered by `agent.wing === wing`;
 * otherwise the first 8 go to `"west"` and the next 8 go to `"east"`.
 */
export function buildWingChambers(agents: readonly RosterAgent[], wing: "west" | "east"): MapSprite[] {
  const hasExplicitWing = agents.some((a) => a.wing !== undefined);
  const maxChambers = COLS * ROWS;
  const selected = (
    hasExplicitWing
      ? agents.filter((a) => a.wing === wing)
      : wing === "west"
        ? agents.slice(0, maxChambers)
        : agents.slice(maxChambers, maxChambers * 2)
  ).slice(0, maxChambers);

  return selected.map((agent, i) => {
    const rosterIndex = agents.indexOf(agent);
    const paletteIndex = rosterIndex >= 0 ? rosterIndex : i;
    const color =
      agent.color && HEX_COLOR.test(agent.color)
        ? agent.color
        : AGENT_COLOR_PALETTE[paletteIndex % AGENT_COLOR_PALETTE.length]!;
    return {
      id: agent.name,
      label: agent.chamberLabel?.trim() || `${cap(agent.name)}'s Chamber`,
      desc: agent.chamberDesc?.trim() || primaryRoleTitle(agent) || "Chamber",
      icon: agent.chamberIcon?.trim() || "🏠",
      color,
      rect: { ...cell(i), width: CARD_SIZE, height: CARD_SIZE },
    };
  });
}
