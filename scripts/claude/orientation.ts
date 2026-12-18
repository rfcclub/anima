/**
 * Project orientation for the four projects worked on every day.
 *
 * The per-turn recall hook injects one short orientation head (what the project
 * is, where its repo and docs live, how it is driven, how it relates to anima,
 * its present state and open work) on the first eligible turn that names the
 * project, so the agent does not have to know to ask.
 *
 * Every head names its source and recorded date and is deliberately short: it
 * points at the repositories for detail. The source line is derived from the
 * repository paths the head declares it was written from, so verification and
 * provenance cannot drift apart. A head whose source is newer than the recorded
 * date is marked stale in the injected text, and the text says that a stale or
 * unrecorded head must be checked by a search instead of asserted.
 *
 * A head is injected complete or not at all: one that does not fit the budget
 * left is deferred, never cut into a partial introduction. Each head also
 * carries a stable key derived from its canonical content, so deduplication
 * recognises the same head however the budget or freshness changed its text.
 *
 * This file is committed and public, so it carries no personal data, host paths,
 * credentials or private content.
 */
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join, resolve } from "node:path";

/** One repository path a head was written from; freshness and provenance follow exactly these. */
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
  /** ISO date (YYYY-MM-DD) of the recorded source. */
  date: string;
  /** The exact repository paths the date covers: both what freshness checks and what the source line names. */
  checks: readonly SourceCheck[];
  /** The head itself: what / where / how driven / relation / state, plus the live-state caveat. */
  summary: string;
}

/** Total characters one invocation may spend on orientation heads, across every project named. */
export const ORIENTATION_BUDGET_CHARS = 1200;

export const ORIENTATIONS: readonly Orientation[] = [
  {
    project: "anima",
    aliases: ["anima"],
    date: "2026-12-09",
    checks: [
      { repository: "anima", path: "README.md" },
      { repository: "anima", path: "CLAUDE.md" },
    ],
    summary: [
      "What: the colony runtime — a Bun/TypeScript server (agents, memory, narrative, garden) and a React SPA in src/ui.",
      "Where: repo rfcclub/anima; docs/ and CLAUDE.md.",
      "Driven: `bun start` (src/server.ts, port 3700), `bun test`, `bun run typecheck`, `bun run deploy`.",
      "Relation: the host; orca gates its changes, colony-mesh is its A2A bus, garden-hub the control plane.",
      "Open work: openspec/changes/.",
      "Live state: repository facts only, not whether a server is running.",
    ].join(" "),
  },
  {
    project: "orca",
    aliases: ["orca"],
    date: "2026-12-09",
    checks: [{ repository: "anima", path: "openspec/changes" }],
    summary: [
      "What: the workflow framework that drives OpenSpec changes from intent to verified code.",
      "Where: repo rfcclub/orca; this head follows anima's change records, not an orca checkout.",
      "Driven inside a change: `orca gate-plan`, `orca record-red`, `orca verify`, `orca gate-code`.",
      "Relation: it gates anima's changes, kept in openspec/changes/.",
      "Open work: tracked in rfcclub/orca.",
      "Live state: not a running gate or a passed verification.",
    ].join(" "),
  },
  {
    project: "colony-mesh",
    aliases: ["colony-mesh"],
    date: "2026-12-09",
    checks: [
      { repository: "anima", path: "package.json" },
      { repository: "anima", path: "docs/mesh-mcp-runtime-usage.md" },
    ],
    summary: [
      "What: the agent-to-agent bus (A2A, mesh IDs), exposed to CLIs as one MCP server named `colony-mesh`.",
      "Where: repo rfcclub/colony-mesh; in anima a private Git dependency pinned in package.json.",
      "Driven: mesh_send, mesh_peek, mesh_ack, mesh_thread, per docs/mesh-mcp-runtime-usage.md.",
      "Relation: anima's A2A transport; anima no longer uses the retired MeshBus.",
      "Open work: tracked in rfcclub/colony-mesh.",
      "Live state: not which peers are connected now.",
    ].join(" "),
  },
  {
    project: "garden-hub",
    aliases: ["garden-hub"],
    date: "2026-12-08",
    checks: [
      { repository: "garden-hub", path: "README.md" },
      { repository: "garden-hub", path: "INSTALL.md" },
    ],
    summary: [
      "What: a small local-first control plane for running several coding agents side by side, in plain Node.js: tools/ghub-log.mjs, tools/ghub-mcp-server.mjs, tools/ghub-dashboard.mjs, extensions/garden-hub-wake.mjs.",
      "Where/driven: repo rfcclub/garden-hub, docs README.md and INSTALL.md; `node tools/ghub-dashboard.mjs`, one MCP registration per client.",
      "Relation: it observes the colony; anima's src/garden is separate scaffolding.",
      "Open work: openspec/changes/, tracked in rfcclub/garden-hub.",
      "Live state: not whether a dashboard or wake bridge is running now.",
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

/** A `.git` directory is a repository root; a `.git` file is a linked worktree of one. */
function gitMarker(path: string): "repository" | "worktree" | undefined {
  try {
    const stat = lstatSync(join(path, ".git"));
    return stat.isDirectory() ? "repository" : stat.isFile() ? "worktree" : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The project a working directory belongs to, if any. Walks the path from the
 * deepest segment upward, so a checkout under a project's own name is found even
 * when the working tree is a nested worktree directory. The walk stops at the
 * first repository root it reaches: a directory that merely sits under an
 * ancestor named after a project (`<root>/anima/scratch`) is not that project.
 * A linked worktree (`.git` file) does not stop it, so `<root>/anima/<work>/tree`
 * still resolves to anima.
 */
export function projectForDirectory(directory: string | undefined): string | undefined {
  if (!directory) return undefined;
  const segments = resolve(directory).split(/[/\\]/).filter(Boolean);
  for (let depth = segments.length; depth > 0; depth -= 1) {
    const project = BY_DIRECTORY.get(segments[depth - 1]!.toLowerCase());
    if (project) return project;
    const path = `/${segments.slice(0, depth).join("/")}`;
    if (gitMarker(path) === "repository") return undefined;
  }
  return undefined;
}

export function orientationFor(project: string): Orientation | undefined {
  return ORIENTATIONS.find((orientation) => orientation.project === project);
}

/**
 * The one source descriptor for a head: the repository paths it declares (used
 * both by the freshness check and by the injected source line) and its date.
 */
export function orientationSource(orientation: Orientation): string {
  const byRepository = new Map<string, string[]>();
  for (const check of orientation.checks) {
    const paths = byRepository.get(check.repository) ?? [];
    paths.push(check.path);
    byRepository.set(check.repository, paths);
  }
  const parts = [...byRepository].map(([repository, paths]) => `rfcclub/${repository} ${paths.join(", ")}`);
  return `${parts.join("; ") || "no recorded source"} @ ${orientation.date}`;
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
  stale: " STALE: source changed after this date; search before relying.",
  unknown: " Source not re-verified; search before relying.",
};

/** The whole recorded head, always carrying its project, source, date and freshness caveat. Never trimmed. */
export function renderOrientation(orientation: Orientation, freshness: Freshness = "unknown"): string {
  return `Orientation: ${orientation.project}\n${orientation.summary}\n(source: ${orientationSource(orientation)})${FRESHNESS_NOTE[freshness]}`;
}

/**
 * A stable, namespaced key for one head: its canonical content, independent of
 * the budget and of the freshness caveat. Deduplication records this instead of
 * the rendered text, so a head delivered once is not repeated merely because a
 * later turn gives it a different share, while changed content is delivered again.
 */
export function orientationKey(orientation: Orientation): string {
  const canonical = `${orientation.project}\n${orientation.summary}`;
  return `orientation:v1:${orientation.project}:${createHash("sha256").update(canonical).digest("hex")}`;
}

/** Text for a project with no recorded head: the hook says so instead of letting the agent guess. */
export function renderMissing(project: string): string {
  return `Orientation: ${project}\nNo orientation is recorded for ${project}. Search Hindsight and the project's repository before answering; do not guess.`;
}

/** One head as the hook delivers it: the complete text plus the stable key deduplication records. */
export interface OrientationHead {
  project: string;
  key: string;
  text: string;
}

/** Where one turn's orientation heads come from. */
export interface OrientationSource {
  /** Complete heads for the projects the prompt names, or the working directory's project; already within budget. */
  heads(prompt: string, directoryOrProject?: string): OrientationHead[];
  /**
   * All candidate heads before budget packing, paired with `budgetChars` so
   * deduplication can skip already-delivered heads before spending the budget.
   */
  candidates?(prompt: string, directoryOrProject?: string): OrientationHead[];
  budgetChars?: number;
}

export interface SelectOptions {
  budgetChars?: number;
  freshness?(orientation: Orientation): Freshness;
  /** Canonical head keys already delivered in the session; skipped before spending budget. */
  seenKeys?: ReadonlySet<string>;
}

/**
 * The heads for one prompt. `directoryOrProject` is a checkout directory or the
 * repo root's name; a name that is not one of the four projects adds nothing.
 */
export function orientationHeads(prompt: string, directoryOrProject?: string, options: SelectOptions = {}): OrientationHead[] {
  return selectOrientations(prompt, projectForDirectory(directoryOrProject), options).heads;
}

/** The committed heads with observed freshness (local checkout dates) resolved per head. */
export function committedOrientation(options: SelectOptions = {}): OrientationSource {
  return {
    budgetChars: options.budgetChars,
    heads: (prompt, directory) => orientationHeads(prompt, directory, options),
    candidates: (prompt, directory) => orientationHeads(prompt, directory, { ...options, budgetChars: Number.POSITIVE_INFINITY }),
  };
}

/**
 * Heads for the projects a prompt names, in mention order, plus the working
 * directory's project when the prompt names none of them. A head is emitted
 * whole or not at all: one whose complete text does not fit the budget still
 * left is deferred (never cut into a partial introduction) and stays eligible on
 * a later turn.
 */
export function selectOrientations(
  prompt: string,
  directoryProject?: string,
  options: SelectOptions = {},
): { heads: OrientationHead[]; deferred: string[] } {
  const projects = projectMentions(prompt);
  // The working directory's project joins only when the prompt names none of the
  // four: a prompt that names a project asks about that project, and adding the
  // cwd project as well would split the budget and crowd it out.
  if (projects.length === 0 && directoryProject) projects.push(directoryProject);
  const heads: OrientationHead[] = [];
  const deferred: string[] = [];
  if (projects.length === 0) return { heads, deferred };
  let remaining = options.budgetChars ?? ORIENTATION_BUDGET_CHARS;
  for (const project of projects) {
    const orientation = orientationFor(project);
    const key = orientation ? orientationKey(orientation) : `orientation:v1:missing:${project}`;
    if (options.seenKeys?.has(key)) continue;
    const text = orientation
      ? renderOrientation(orientation, options.freshness?.(orientation) ?? "unknown")
      : renderMissing(project);
    // Heads are joined with a blank line, so every head after the first costs two more characters.
    const cost = text.length + (heads.length > 0 ? 2 : 0);
    if (cost > remaining) {
      deferred.push(project);
      continue;
    }
    heads.push({ project, key, text });
    remaining -= cost;
  }
  return { heads, deferred };
}
