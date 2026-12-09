/**
 * Project orientation for the four projects worked on every day.
 *
 * The per-turn recall hook injects one short orientation head (what the project
 * is, where its repo and docs live, how it is driven, how it relates to anima,
 * its present state and open work) on the first eligible turn that names the
 * project, so the agent does not have to know to ask.
 *
 * Every head names its source and recorded date and is deliberately short: it
 * points at the repositories for detail. A head whose source is newer than the
 * recorded date is marked stale in the injected text, and the text says that a
 * stale or unrecorded head must be checked by a search instead of asserted.
 *
 * This file is committed and public, so it carries no personal data, host paths,
 * credentials or private content.
 */

/** One repository path a head was written from; freshness follows exactly these. */
export interface SourceCheck {
  /** Checkout name of the repository the path lives in. */
  repository: string;
  /** File or directory, relative to the repository root. */
  path: string;
}

export interface Orientation {
  /** Canonical project name as it appears in the injected text. */
  project: string;
  /** Exact whole tokens that trigger this head; a bare short name such as "orca" counts. */
  aliases: readonly string[];
  /** The source this head was written from, with its commit and date. */
  source: string;
  /** ISO date (YYYY-MM-DD) of the recorded source. */
  date: string;
  /** The exact repository paths the date covers, so freshness checks what the head was written from. */
  checks: readonly SourceCheck[];
  /** The head itself: what / where / how driven / relation / state, plus the live-state caveat. */
  summary: string;
}

/** Total characters one invocation may spend on orientation heads, across every project named. */
export const ORIENTATION_BUDGET_CHARS = 1200;
/** Smallest share a single head may take; below this it is deferred instead of being emitted as a stub. */
export const ORIENTATION_MIN_ENTRY_CHARS = 240;
/** Below this many characters left after the title and source line a head has no room to say anything. */
const MIN_BODY_CHARS = 40;

export const ORIENTATIONS: readonly Orientation[] = [
  {
    project: "anima",
    aliases: ["anima"],
    source: "rfcclub/anima README.md and CLAUDE.md @ ab7cb77 (2026-12-09)",
    date: "2026-12-09",
    checks: [
      { repository: "anima", path: "README.md" },
      { repository: "anima", path: "CLAUDE.md" },
    ],
    summary: [
      "Repo facts: the colony runtime hosting persistent, identity-grounded agents (rooms) as a Bun/TypeScript server (agents, memory, narrative, garden) with a React SPA in src/ui (Agent Town). Repo rfcclub/anima; docs/ and docs-site/, contributor guide CLAUDE.md.",
      "Driven with Bun 1.4.4: `bun start` (src/server.ts, port 3700), `ANIMA_UI_ENABLED=true bun start` for the UI, `bun cli talk <agent> <message>`, `bun test`, `bun run typecheck`, `bun run deploy` (scripts/deploy.sh).",
      "Relation: the host here; orca gates its OpenSpec changes, colony-mesh is its A2A dependency, garden-hub is the control plane for the colony.",
      "State: open changes live in openspec/changes/ (for example work-revise-recovery, fovea-code-map-slice1); issues are tracked in rfcclub/anima.",
      "Live state: this head records the repository only; it does not establish whether a server or deployment is currently running.",
    ].join(" "),
  },
  {
    project: "orca",
    aliases: ["orca"],
    source: "rfcclub/anima openspec/changes/*/tasks.md @ ab7cb77 (2026-12-09); the rfcclub/orca checkout was not read on this host",
    date: "2026-12-09",
    checks: [{ repository: "anima", path: "openspec/changes" }],
    summary: [
      "Repo facts: the workflow framework (formerly LoomKit) that drives OpenSpec changes from intent to verified code. Repo rfcclub/orca (remote rfcclub/orca), which carries openspec/ and no docs/ directory.",
      "Driven from inside a change: `orca gate-plan`, `orca record-red`, `orca verify`, `orca gate-code`, as recorded in anima's openspec/changes/*/tasks.md.",
      "Relation: it gates anima's changes; anima keeps the change folders in openspec/changes/.",
      "State: open work is tracked in rfcclub/orca; it was not read for this head, so search before relying on its current state.",
      "Live state: this head records the repository only; it does not establish a running gate or a passed verification.",
    ].join(" "),
  },
  {
    project: "colony-mesh",
    aliases: ["colony-mesh"],
    source: "rfcclub/anima package.json and docs/mesh-mcp-runtime-usage.md @ ab7cb77 (2026-12-09)",
    date: "2026-12-09",
    checks: [
      { repository: "anima", path: "package.json" },
      { repository: "anima", path: "docs/mesh-mcp-runtime-usage.md" },
    ],
    summary: [
      "Repo facts: the agent-to-agent bus with mesh IDs, A2A only, exposed to CLI runtimes as one MCP server named `colony-mesh`. Repo rfcclub/colony-mesh; in anima it is a private Git dependency pinned in package.json and the lockfile, so a sibling checkout is unnecessary.",
      "Driven with `colony-mesh` (MCP): mesh_send, mesh_peek, mesh_pull, mesh_ack, mesh_status, mesh_thread, mesh_subscribe, mesh_unsubscribe, mesh_register_recipient, mesh_unregister_recipient. Usage is documented in docs/mesh-mcp-runtime-usage.md.",
      "Relation: anima depends on it for A2A; anima no longer reads or writes the retired MeshBus mailbox (src/mesh-a2a/no-meshbus.test.ts).",
      "State: open work is tracked in rfcclub/colony-mesh; it was not read for this head, so search before relying on its current state.",
      "Live state: this head records the repository only; it does not establish which peers are connected now.",
    ].join(" "),
  },
  {
    project: "garden-hub",
    aliases: ["garden-hub"],
    source: "rfcclub/garden-hub README.md @ 494b8a7 (2026-12-08)",
    date: "2026-12-08",
    checks: [{ repository: "garden-hub", path: "README.md" }],
    summary: [
      "Repo facts: a small local-first control plane for running several coding agents side by side, as four plain Node.js parts: tools/ghub-log.mjs (append-only JSONL event log), tools/ghub-mcp-server.mjs (durable threaded messages plus GitHub PR handoff), tools/ghub-dashboard.mjs (read-only loopback dashboard), extensions/garden-hub-wake.mjs (opt-in wake bridge). Repo rfcclub/garden-hub; docs: README.md, INSTALL.md, docs/channel-wake.md.",
      "Driven with Node: `node tools/ghub-log.mjs emit --type <type> --agent <id> --payload <json>`, `node tools/ghub-dashboard.mjs` (http://127.0.0.1:47820/), and one MCP registration per client (`claude mcp add garden-hub ...`). Its venice/ advisory layer is a one-line pointer only.",
      "Relation: it observes the colony; anima's src/garden is separate scaffolding that production code does not import.",
      "State: open changes live in openspec/changes/ (for example garden-hub-session-control-plane, ghub-needs-owner-queue-2).",
      "Live state: this head records the repository only; it does not establish whether a dashboard, service or wake bridge is running now.",
    ].join(" "),
  },
];

const BY_ALIAS = new Map<string, Orientation>();
for (const orientation of ORIENTATIONS) for (const alias of orientation.aliases) BY_ALIAS.set(alias, orientation);

/** Directory names that name a project, including the checkout names used for the four repos. */
const BY_DIRECTORY = new Map<string, string>([
  ["anima", "anima"],
  ["orca", "orca"],
  ["colony-mesh", "colony-mesh"],
  ["garden-hub", "garden-hub"],
]);

/**
 * Projects a prompt names, in the order they first appear. Whole hyphenated or
 * single-word tokens only, so "garden-hubby", "huorcast" and "colony mesh" do
 * not match. Bare short names count: "orca" (4 characters) must trigger without
 * lowering the 12-character minimum that ordinary recall keeps.
 */
export function projectMentions(prompt: string): string[] {
  const tokens = prompt.toLowerCase().split(/[^a-z0-9-]+/).filter(Boolean);
  const found: Array<{ project: string; index: number }> = [];
  const seen = new Set<string>();
  for (const [index, token] of tokens.entries()) {
    const orientation = BY_ALIAS.get(token);
    if (!orientation || seen.has(orientation.project)) continue;
    seen.add(orientation.project);
    found.push({ project: orientation.project, index });
  }
  return found.sort((a, b) => a.index - b.index).map((entry) => entry.project);
}

/**
 * The project a working directory belongs to, if any. Walks the path from the
 * deepest segment upward so a checkout under a project's own name is found even
 * when the working tree itself is a nested worktree directory.
 */
export function projectForDirectory(directory: string | undefined): string | undefined {
  if (!directory) return undefined;
  const segments = directory.replace(/[/\\]+$/, "").split(/[/\\]/).filter(Boolean).reverse();
  for (const segment of segments) {
    const project = BY_DIRECTORY.get(segment.toLowerCase());
    if (project) return project;
  }
  return undefined;
}

export function orientationFor(project: string): Orientation | undefined {
  return ORIENTATIONS.find((orientation) => orientation.project === project);
}

export type Freshness = "current" | "stale" | "unknown";

/** A source date newer than the recorded date makes the head stale; no observed date leaves it unknown. */
export function orientationFreshness(orientation: Orientation, observedSourceDate: string | undefined): Freshness {
  if (!observedSourceDate || !/^\d{4}-\d{2}-\d{2}$/.test(observedSourceDate)) return "unknown";
  return observedSourceDate > orientation.date ? "stale" : "current";
}

/** A warning when the observed source is newer than the recorded date, otherwise undefined. */
export function orientationWarning(orientation: Orientation, observedSourceDate: string | undefined): string | undefined {
  if (orientationFreshness(orientation, observedSourceDate) !== "stale") return undefined;
  return `orientation for ${orientation.project} is older than its source (${observedSourceDate}); search the repo before relying on it`;
}

const FRESHNESS_NOTE: Record<Freshness, string> = {
  current: "",
  stale: " STALE: the source changed after this date, so search the repo before relying on this head.",
  unknown: " The source date was not re-checked here; treat this as a past record and search before relying on it.",
};

/** The whole recorded head, always carrying its project, source, date and freshness caveat. Never trimmed. */
export function renderOrientation(orientation: Orientation, freshness: Freshness = "unknown"): string {
  return `Orientation: ${orientation.project}\n${orientation.summary}\n(source: ${orientation.source}; recorded ${orientation.date})${FRESHNESS_NOTE[freshness]}`;
}

/** One head trimmed to its share; "" when the share leaves no room for a body at all. */
export function renderOrientationHead(orientation: Orientation, maxChars: number, freshness: Freshness = "unknown"): string {
  const whole = renderOrientation(orientation, freshness);
  if (whole.length <= maxChars) return whole;
  const title = `Orientation: ${orientation.project}\n`;
  const footer = `\n(source: ${orientation.source}; recorded ${orientation.date})${FRESHNESS_NOTE[freshness]}`;
  const room = maxChars - title.length - footer.length;
  if (room < MIN_BODY_CHARS) return "";
  const body = `${orientation.summary.slice(0, room - 1).trimEnd()}…`;
  return `${title}${body}${footer}`;
}

/** Text for a project with no recorded head: the hook says so instead of letting the agent guess. */
export function renderMissing(project: string): string {
  return `Orientation: ${project}\nNo orientation is recorded for ${project}. Search Hindsight and the project's repository before answering; do not guess.`;
}

/** Where one turn's orientation heads come from. */
export interface OrientationSource {
  /** Heads for the projects the prompt names, or the working directory's project; already within budget. */
  heads(prompt: string, directoryOrProject?: string): string[];
}

/**
 * The heads for one prompt. `directoryOrProject` is a checkout directory name or
 * the repo root's basename; a name that is not one of the four projects adds nothing.
 */
export function orientationHeads(prompt: string, directoryOrProject?: string): string[] {
  return selectOrientations(prompt, projectForDirectory(directoryOrProject)).blocks;
}

/** The default source: the committed heads, selected for the prompt and project. */
export const COMMITTED_ORIENTATION: OrientationSource = { heads: orientationHeads };

/**
 * Heads for the projects a prompt names, in mention order, plus the working
 * directory's project when the prompt names none of them. The budget is split
 * evenly; a project whose share would fall below ORIENTATION_MIN_ENTRY_CHARS is
 * deferred whole (never cut to a stub) and stays eligible on a later turn.
 */
export function selectOrientations(
  prompt: string,
  directoryProject?: string,
  options: { budgetChars?: number; freshness?(orientation: Orientation): Freshness } = {},
): { blocks: string[]; deferred: string[] } {
  const projects = projectMentions(prompt);
  // The working directory's project joins only when the prompt names none of the
  // four: a prompt that names a project asks about that project, and adding the
  // cwd project as well would split the budget and crowd it out.
  if (projects.length === 0 && directoryProject) projects.push(directoryProject);
  const blocks: string[] = [];
  const deferred: string[] = [];
  if (projects.length === 0) return { blocks, deferred };
  const budget = options.budgetChars ?? ORIENTATION_BUDGET_CHARS;
  const share = Math.min(budget, Math.floor(budget / projects.length));
  if (share < ORIENTATION_MIN_ENTRY_CHARS) return { blocks, deferred: [...projects] };
  for (const project of projects) {
    const orientation = orientationFor(project);
    if (!orientation) {
      blocks.push(renderMissing(project));
      continue;
    }
    const freshness = options.freshness?.(orientation) ?? "unknown";
    const block = renderOrientationHead(orientation, share, freshness);
    if (block) blocks.push(block);
    else deferred.push(project);
  }
  return { blocks, deferred };
}
