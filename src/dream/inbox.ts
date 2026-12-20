import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentMemoryStore } from "../memory/contract";

/**
 * Memory → inbox extraction (rfcclub/anima#666).
 *
 * The reflection pipeline has three stages: consolidation (the memory store
 * already fills from pulse outputs, sessions and mesh talk), extraction (this
 * file: raw memory entries distilled into proposals) and reflection (an agent
 * turn that judges each proposal and edits its own substrate for what it
 * keeps). Extraction only ever writes a proposal list; reading it decides
 * nothing, so a proposal never becomes a rule by itself.
 */

/** A memory entry as extraction sees it. Structurally a subset of AgentMemoryEntry. */
export interface MemoryCandidate {
  id: string;
  content: string;
  tags: string[];
  confidence: number;
  /** Where the entry came from; platform bookkeeping is excluded by source too. */
  source?: string;
  /** ISO time the entry was recorded; names the newest entry of a group. */
  createdAt?: string;
}

/** A proposal waiting in the inbox for the agent to judge. */
export interface InboxProposal {
  /** One-line claim distilled from the evidence. */
  claim: string;
  /** The tag all evidence entries share; this is what the claim is about. */
  tags: string[];
  /** Memory entry ids the claim was distilled from. */
  sources: string[];
  /** What each evidence entry says (clipped), so the claim can be checked against
   *  the entries counted for it. The claim is the newest of these. */
  supporting?: string[];
  /** How many memory entries back the claim. */
  evidenceCount: number;
  /** Mean confidence of the evidence, 0–1. */
  confidence: number;
}

/** Follows the promotion rule used elsewhere: at or above this confidence
 *  a memory may become substrate, below it stays an observation. */
export const INBOX_MIN_CONFIDENCE = 0.72;
/** One mention is not a pattern: a claim needs at least this many entries. */
export const INBOX_MIN_EVIDENCE = 3;

/** Platform bookkeeping that must never be judged as if the agent had observed
 *  it. A reflection run stores its own audit note back into memory; feeding
 *  that note into the next extraction would let the reflection's output become
 *  its own input. */
export const EXCLUDED_TAGS: ReadonlySet<string> = new Set(["reflection-audit"]);
export const EXCLUDED_SOURCES: ReadonlySet<string> = new Set(["reflection-turn"]);

const NEGATION =
  /\b(never|not|no longer|stop|avoid|cannot|(?:do|does|did|is|are|was|were|has|have|had|can|could|should|would|must|won|wouldn|shouldn|couldn|isn|aren|wasn|weren|hasn|haven|hadn|doesn|didn|don|ain)['\u2019]t|dont|doesnt|didnt|isnt|arent|wasnt|werent|hasnt|havent|hadnt|shouldnt|wouldnt|couldnt)\b/i;
/** Phrases like "never forget to <axiom>" affirm rather than negate the following clause. */
const AFFIRMING_DOUBLE_NEGATION =
  /\b(?:never|not|do(?:es)?|cannot|(?:do|does|must|should|would|could)(?:n['\u2019]?t|nt))(?:\s+ever)?\s+forget\s+to\b/gi;
/** Post-axiom qualifiers like ", not only when asked" broaden rather than negate the axiom. */
const AFFIRMING_QUALIFIER = /\bnot\s+(?:only|just|merely|simply)\b/gi;
const CLAUSE_SEPARATORS = [".", "!", "?", "\n", ";", ":"] as const;
/** Softer breaks: a short run of words before one is an interjection that still
 *  belongs to the clause ("never, ever ...", "do not, under any circumstances, ..."). */
const SOFT_SEPARATOR = /,|\u2014|--/g;
/** Longest run of words, between soft breaks, treated as an interjection. */
const INTERJECTION_MAX_WORDS = 4;
const WORD_CHAR = /[\p{L}\p{N}_]/u;
/** Characters either side of an axiom phrase searched for a negation. */
const NEGATION_WINDOW = 40;

/** Supporting entries are stored as a one-line JSON array, so a pipe or comma
 *  inside an entry survives the round trip. */
function parseSupporting(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === "string").map((t) => t.trim()).filter(Boolean);
    }
  } catch {
    // fall through to the legacy delimiter format
  }
  return value.split(" | ").map((text) => text.trim()).filter(Boolean);
}

function clipLine(text: string, max = 240): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? oneLine.slice(0, max - 2) + " …" : oneLine;
}

/** Axioms the agent must not contradict, read from AXIOMS.md bullets. */
export function loadAxioms(roomDir: string): string[] {
  const path = join(roomDir, "AXIOMS.md");
  if (!existsSync(path)) return [];
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .map((line) => line.trim())
    // Accept "-", "*" and "+" bullets and "1." / "1)" numbered items.
    .map((line) => /^(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line)?.[1]?.trim() ?? "")
    .filter((line) => line.length > 0);
}

function hasWordBoundaries(text: string, start: number, end: number): boolean {
  const first = text[start];
  const last = text[end - 1];
  const before = start > 0 ? text[start - 1] : undefined;
  const after = end < text.length ? text[end] : undefined;
  if (first && WORD_CHAR.test(first) && before && WORD_CHAR.test(before)) return false;
  if (last && WORD_CHAR.test(last) && after && WORD_CHAR.test(after)) return false;
  return true;
}

/** True when `content` states the opposite of `axiom` (mentions it under a negation). */
function contradicts(content: string, axiom: string): boolean {
  const lower = content.toLowerCase();
  const needle = axiom.trim().toLowerCase();
  if (!needle) return false;
  let at = lower.indexOf(needle);
  while (at !== -1) {
    const end = at + needle.length;
    if (hasWordBoundaries(lower, at, end)) {
      // Scope negation checks to the clause around the word-bounded axiom match,
      // excluding the axiom text itself and affirming phrases like "never forget to".
      let clauseStart = 0;
      for (const sep of CLAUSE_SEPARATORS) {
        const idx = lower.lastIndexOf(sep, at - 1);
        if (idx !== -1) clauseStart = Math.max(clauseStart, idx + sep.length);
      }
      let clauseEnd = lower.length;
      for (const sep of CLAUSE_SEPARATORS) {
        const idx = lower.indexOf(sep, end);
        if (idx !== -1) clauseEnd = Math.min(clauseEnd, idx);
      }
      // Soft breaks split the clause, but short segments just before the axiom
      // are interjections, so a negation behind them still applies.
      const left = lower.slice(clauseStart, at);
      // starts[i] is where segment i begins in `left`.
      const starts = [0, ...[...left.matchAll(SOFT_SEPARATOR)].map((m) => m.index! + m[0].length)];
      let softStart = starts[starts.length - 1]!;
      for (let i = starts.length - 2; i >= 0; i--) {
        const segment = left.slice(starts[i], starts[i + 1]);
        if (segment.trim().split(/\s+/).filter(Boolean).length > INTERJECTION_MAX_WORDS) break;
        softStart = starts[i]!;
      }
      const from = Math.max(clauseStart + softStart, at - NEGATION_WINDOW);
      const before = lower.slice(from, at);
      // Keep trailing negations after a soft break (", but not with strangers", ", never ..."),
      // but blank affirming qualifiers (", not only ...") before applying the window so a match
      // straddling NEGATION_WINDOW cannot leave a stray "not".
      const after = lower.slice(end, clauseEnd)
        .replace(AFFIRMING_QUALIFIER, (match) => " ".repeat(match.length))
        .slice(0, NEGATION_WINDOW);
      const surrounding = `${before} ${after}`.replace(AFFIRMING_DOUBLE_NEGATION, " ");
      if (NEGATION.test(surrounding)) return true;
    }
    at = lower.indexOf(needle, at + 1);
  }
  return false;
}

/** Normalized text used to recognise repeated observations of the same claim. */
function claimKey(content: string): string {
  return content.replace(/\s+/g, " ").trim().toLowerCase();
}

function isExcluded(entry: MemoryCandidate): boolean {
  if (entry.tags.some((tag) => EXCLUDED_TAGS.has(tag))) return true;
  return entry.source !== undefined && EXCLUDED_SOURCES.has(entry.source);
}

function newestEntry(entries: readonly MemoryCandidate[]): MemoryCandidate {
  let best = entries[entries.length - 1]!;
  let bestTime = Date.parse(best.createdAt ?? "");
  for (const entry of entries) {
    const time = Date.parse(entry.createdAt ?? "");
    if (Number.isNaN(time)) continue;
    if (Number.isNaN(bestTime) || time >= bestTime) {
      best = entry;
      bestTime = time;
    }
  }
  return best;
}

/** Group by tag; the newest entry of a surviving group names the claim.
 *
 *  A tag group is only a starting point. Entries that contradict the agent's
 *  axioms are dropped, and repeated observations of the same claim collapse
 *  into one (`claimKey`), because three copies of a sentence are one
 *  observation and must not inflate either the evidence count or the mean
 *  confidence. Both thresholds are then applied to that filtered, deduplicated
 *  set — never to the raw group — so a published proposal always meets them. */
export function extractProposals(
  entries: MemoryCandidate[],
  options: { axioms?: readonly string[] } = {},
): InboxProposal[] {
  const axioms = options.axioms ?? [];
  const groups = new Map<string, MemoryCandidate[]>();
  for (const entry of entries) {
    // First tag wins: tags are ordered most specific first, and each entry must
    // support exactly one proposal so multi-tag entries are not counted twice.
    const tag = entry.tags[0];
    if (!tag || isExcluded(entry)) continue;
    const group = groups.get(tag);
    if (group) group.push(entry);
    else groups.set(tag, [entry]);
  }

  const proposals: InboxProposal[] = [];
  for (const [tag, group] of groups) {
    const unopposed = group.filter((entry) => !axioms.some((axiom) => contradicts(entry.content, axiom)));
    // Repeated observations of the same claim collapse to one piece of
    // evidence. The claim is named by the entry with the latest `createdAt`;
    // input order (store.bootstrap() is not chronological) only breaks ties
    // and covers entries that carry no timestamp.
    const byClaim = new Map<string, MemoryCandidate>();
    for (const entry of unopposed) byClaim.set(claimKey(entry.content), entry);
    const supported = [...byClaim.values()];
    // Re-applied here, not on `group`: filtering and deduplication can remove
    // entries, so this is the set the proposal will actually claim to rest on.
    if (supported.length < INBOX_MIN_EVIDENCE) continue;
    const confidence = supported.reduce((sum, entry) => sum + entry.confidence, 0) / supported.length;
    if (confidence < INBOX_MIN_CONFIDENCE) continue;
    const newest = newestEntry(unopposed);
    proposals.push({
      claim: clipLine(newest.content),
      tags: [tag],
      sources: supported.map((entry) => entry.id),
      supporting: supported.map((entry) => clipLine(entry.content, 120)),
      evidenceCount: supported.length,
      confidence: Math.round(confidence * 1000) / 1000,
    });
  }
  return proposals;
}

export function renderInbox(agentName: string, proposals: readonly InboxProposal[]): string {
  const lines = [
    `# INBOX — ${agentName}`,
    "",
    `- Extracted: ${new Date().toISOString()}`,
    "- These are proposals. Nothing here is a rule until you judge it and write it into your own substrate.",
    "",
  ];
  if (proposals.length === 0) {
    lines.push("(no proposals this pass)", "");
    return lines.join("\n");
  }
  proposals.forEach((proposal, index) => {
    lines.push(
      `## Proposal ${index + 1}`,
      `- claim: ${clipLine(proposal.claim)}`,
      `- tags: ${proposal.tags.join(", ")}`,
      `- confidence: ${proposal.confidence}`,
      `- evidence: ${proposal.evidenceCount}`,
      `- sources: ${proposal.sources.join(", ")}`,
      ...(proposal.supporting?.length
        ? [`- supporting: ${JSON.stringify(proposal.supporting.map((text) => clipLine(text, 120)))}`]
        : []),
      "",
    );
  });
  return lines.join("\n");
}

/** Write the extraction pass's proposals to the agent's staging/INBOX.md. */
export async function writeInbox(
  roomDir: string,
  agentName: string,
  proposals: readonly InboxProposal[],
): Promise<string> {
  const stagingDir = join(roomDir, "staging");
  await mkdir(stagingDir, { recursive: true });
  const path = join(stagingDir, "INBOX.md");
  await writeFile(path, renderInbox(agentName, proposals), "utf-8");
  return path;
}

/** Read the agent's inbox. `undefined` means there is nothing to judge. */
export async function readInbox(roomDir: string): Promise<InboxProposal[] | undefined> {
  const path = join(roomDir, "staging", "INBOX.md");
  if (!existsSync(path)) return undefined;
  let text: string;
  try {
    text = await readFile(path, "utf-8");
  } catch {
    return undefined;
  }
  const proposals: InboxProposal[] = [];
  let current: Partial<InboxProposal> | null = null;
  const flush = () => {
    if (current?.claim) {
      proposals.push({
        claim: current.claim,
        tags: current.tags ?? [],
        sources: current.sources ?? [],
        ...(current.supporting ? { supporting: current.supporting } : {}),
        evidenceCount: current.evidenceCount ?? (current.sources ?? []).length,
        confidence: current.confidence ?? 0,
      });
    }
    current = null;
  };
  // Constraint: every field is one line. `renderInbox` guarantees it by passing
  // the claim through `clipLine`, so the reader matches line by line.
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("## ")) {
      flush();
      current = {};
      continue;
    }
    if (!current) continue;
    const match = /^- ([a-z]+):\s*(.*)$/i.exec(line);
    if (!match) continue;
    const [, field, value] = match;
    switch (field!.toLowerCase()) {
      case "claim":
        current.claim = value!;
        break;
      case "tags":
        current.tags = value!.split(",").map((tag) => tag.trim()).filter(Boolean);
        break;
      case "confidence":
        current.confidence = Number(value);
        break;
      case "evidence":
        current.evidenceCount = Number(value);
        break;
      case "supporting":
        current.supporting = parseSupporting(value!);
        break;
      case "sources":
        current.sources = value!.split(",").map((source) => source.trim()).filter(Boolean);
        break;
    }
  }
  flush();
  return proposals;
}

/** Read recent entries from the agent's memory store and write its inbox. */
export async function extractInboxFromMemory(
  roomDir: string,
  agentName: string,
  store: Pick<AgentMemoryStore, "bootstrap">,
  options: { limit?: number } = {},
): Promise<InboxProposal[]> {
  const entries = await store.bootstrap({ maxEntries: options.limit ?? 200 });
  const proposals = extractProposals(
    entries.map((entry) => ({
      id: entry.id,
      content: entry.content,
      tags: entry.tags ?? [],
      confidence: entry.confidence,
      source: entry.source,
      createdAt: entry.createdAt,
    })),
    { axioms: loadAxioms(roomDir) },
  );
  await writeInbox(roomDir, agentName, proposals);
  return proposals;
}
