import { existsSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadRoomConfig } from "../config/types";
import type { AgentMemoryStore } from "./contract";
import type { HindsightLog } from "./hindsight-adapter";
import { agentBank } from "./hindsight-retain";
import { ProposalInbox, defaultProposalInboxDbPath, proposalContentHash } from "./proposal-inbox.ts";

/**
 * Hindsight curation (#673): a server-side job reads the agent's curated
 * Hindsight pages (not raw memory units) and turns each claim into an inbox
 * proposal with provenance. Nothing lands in the substrate here: the agent's
 * own reflection decides what, if anything, is promoted from the inbox.
 *
 * Remote hosts never hold Hindsight credentials; this runs on the server with
 * the rest of the nightly consolidation.
 */
export interface CuratedPage {
  /** Hindsight page id, kept as provenance so a proposal can be traced back. */
  id: string;
  /** Page title, used as the evidence excerpt on every proposal from the page. */
  title: string;
  claims: string[];
}

export interface HindsightCurationOptions {
  agentId: string;
  /** The agent's own Hindsight bank; recorded as the proposal source. */
  bank: string;
  inbox: Pick<ProposalInbox, "append">;
  /** Contents of the neurons already in the agent's substrate, for dedupe and contradiction checks. */
  neuronContents: () => string[];
}

export interface CurationReport {
  /** Claims read from the curated pages. */
  scanned: number;
  /** Claims appended to the inbox as proposals. */
  proposed: number;
  /** Claims already proposed (this run or an earlier one). */
  duplicates: number;
  /** Claims already present as a neuron. */
  skipped: number;
  /** Proposals that contradict a neuron; still proposed, flagged for reflection. */
  conflicts: number;
}

const NEGATIONS = new Set(["not", "never", "no", "none", "cannot", "isnt", "arent", "doesnt", "dont", "wont"]);

/** Lowercase, collapse whitespace and drop surrounding punctuation, so two phrasings of a claim compare equal. */
export function normalizeClaim(claim: string): string {
  return claim
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .replace(/[^\p{L}\p{N}]+$/u, "")
    .trim();
}

function tokens(claim: string): string[] {
  return normalizeClaim(claim)
    .replace(/[^\p{L}\p{N}\s']+/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/** The words of a claim with its negations removed, so two polarities can be compared by subject and predicate. */
function affirm(words: string[]): string[] {
  return words.filter((word) => !NEGATIONS.has(word.replace(/'/g, "")));
}

/**
 * The neuron that a claim contradicts, if any: same subject and predicate, but
 * one side negated. A claim about a different subject is never a contradiction.
 */
export function findContradiction(claim: string, neurons: string[]): string | undefined {
  const claimWords = tokens(claim);
  const claimAffirmative = affirm(claimWords);
  if (claimAffirmative.length === 0) return undefined;
  const claimNegated = claimAffirmative.length !== claimWords.length;
  for (const neuron of neurons) {
    const neuronWords = tokens(neuron);
    const neuronAffirmative = affirm(neuronWords);
    if (neuronAffirmative.length === 0) continue;
    // Same polarity, or a different subject and predicate: not a contradiction.
    if ((neuronAffirmative.length !== neuronWords.length) === claimNegated) continue;
    if (neuronAffirmative.length !== claimAffirmative.length) continue;
    if (neuronAffirmative.every((w, i) => w === claimAffirmative[i])) return neuron;
  }
  return undefined;
}

/**
 * Turns curated Hindsight pages into at-most-one inbox proposal per claim.
 * A claim already known as a neuron is skipped; a claim that contradicts one
 * is proposed anyway and flagged, because only reflection may resolve it.
 */
export function curateHindsightPages(pages: CuratedPage[], options: HindsightCurationOptions): CurationReport {
  const known = new Map<string, string>();
  for (const content of options.neuronContents()) {
    const key = normalizeClaim(content);
    if (key && !known.has(key)) known.set(key, content);
  }

  const report: CurationReport = { scanned: 0, proposed: 0, duplicates: 0, skipped: 0, conflicts: 0 };
  for (const page of pages) {
    for (const raw of page.claims ?? []) {
      report.scanned++;
      const claim = String(raw ?? "").trim().replace(/\s+/g, " ");
      if (!claim) {
        report.skipped++;
        continue;
      }
      const key = normalizeClaim(claim);
      if (known.has(key)) {
        report.skipped++;
        continue;
      }
      const contradiction = findContradiction(claim, [...known.values()]);
      const outcome = options.inbox.append(options.agentId, claim, {
        kind: "hindsight-curation",
        source: options.bank,
        pageId: page.id,
        evidence: page.title,
        ...(contradiction === undefined ? {} : { conflictsWith: proposalContentHash(contradiction) }),
      });
      if (outcome.status === "duplicate") {
        report.duplicates++;
        continue;
      }
      report.proposed++;
      if (contradiction !== undefined) report.conflicts++;
      // One proposal per claim per run, however many pages restate it: the inbox
      // owns that dedupe, so a restatement is reported as a duplicate below.
    }
  }
  return report;
}

const DEFAULT_CONFIG_PATH = join(homedir(), ".hindsight", "coding-agent.json");
const DEFAULT_CURATION_TIMEOUT_MS = 6_000;
const MAX_CURATED_PAGES_PER_RUN = 100;

interface HindsightClientConfig {
  apiUrl: string;
  apiToken: string;
}

interface PageTreeNode {
  id?: unknown;
  name?: unknown;
  kind?: unknown;
  children?: PageTreeNode[];
}

function readHindsightConfig(configPath: string): HindsightClientConfig | null {
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf8")) as { apiUrl?: unknown; apiToken?: unknown };
    if (typeof raw.apiUrl !== "string" || typeof raw.apiToken !== "string" || !raw.apiUrl || !raw.apiToken) {
      return null;
    }
    return { apiUrl: raw.apiUrl.replace(/\/+$/, ""), apiToken: raw.apiToken };
  } catch {
    return null;
  }
}

/** Extract concise claim lines from a curated Hindsight page body; skips headings, fences, and blank lines. */
export function extractClaimsFromMarkdown(body: string): string[] {
  const claims: string[] = [];
  let inFence = false;
  for (const rawLine of body.split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !trimmed || trimmed.startsWith("#") || /^[-*_]{3,}$/.test(trimmed)) continue;
    const stripped = trimmed.replace(/^[-*+]\s+/, "").replace(/^\d+[.)]\s+/, "").trim();
    if (stripped) claims.push(stripped);
  }
  return claims;
}

async function fetchJsonWithTimeout<T>(
  fetchFn: typeof fetch,
  url: string,
  apiToken: string,
  timeoutMs: number,
): Promise<{ ok: boolean; status: number; data?: T }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false, status: res.status };
    return { ok: true, status: res.status, data: await res.json() as T };
  } finally {
    clearTimeout(timer);
  }
}

function collectPageLeaves(nodes: readonly PageTreeNode[], out: Array<{ id: string; name: string }>): void {
  for (const node of nodes) {
    if (out.length >= MAX_CURATED_PAGES_PER_RUN) return;
    if (node?.kind === "page" && typeof node.id === "string" && typeof node.name === "string" && node.id && node.name) {
      out.push({ id: node.id, name: node.name });
    }
    if (Array.isArray(node?.children) && node.children.length > 0) {
      collectPageLeaves(node.children, out);
    }
  }
}

/**
 * Fetch curated Hindsight pages (never raw `/memories` units) from a single bank.
 * Never throws: returns `[]` if Hindsight config is absent, the bank does not exist, or the call fails.
 */
export async function fetchCuratedPagesFromHindsight(options: {
  bank: string;
  agent?: string;
  configPath?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  log?: HindsightLog;
}): Promise<CuratedPage[]> {
  const config = readHindsightConfig(options.configPath ?? DEFAULT_CONFIG_PATH);
  if (!config) return [];

  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_CURATION_TIMEOUT_MS;
  const started = Date.now();
  try {
    const treeUrl = `${config.apiUrl}/v1/default/banks/${encodeURIComponent(options.bank)}/pages/tree`;
    const treeRes = await fetchJsonWithTimeout<{ roots?: PageTreeNode[] }>(
      fetchFn,
      treeUrl,
      config.apiToken,
      timeoutMs,
    );
    if (!treeRes.ok) {
      options.log?.(treeRes.status === 404 ? "info" : "error", "hindsight curation pages tree unavailable", {
        agent: options.agent ?? options.bank,
        bank: options.bank,
        status: treeRes.status,
        latencyMs: Date.now() - started,
      });
      return [];
    }

    const leaves: Array<{ id: string; name: string }> = [];
    collectPageLeaves(Array.isArray(treeRes.data?.roots) ? treeRes.data.roots : [], leaves);
    const pages: CuratedPage[] = [];
    for (const leaf of leaves) {
      const pageUrl = `${config.apiUrl}/v1/default/banks/${encodeURIComponent(options.bank)}/pages/${encodeURIComponent(leaf.id)}`;
      const pageRes = await fetchJsonWithTimeout<{ id?: unknown; name?: unknown; body?: unknown; markdown?: unknown }>(
        fetchFn,
        pageUrl,
        config.apiToken,
        timeoutMs,
      );
      if (!pageRes.ok || !pageRes.data) continue;
      const body = typeof pageRes.data.body === "string" && pageRes.data.body.trim()
        ? pageRes.data.body
        : typeof pageRes.data.markdown === "string"
          ? pageRes.data.markdown
          : "";
      const claims = extractClaimsFromMarkdown(body);
      if (claims.length === 0) continue;
      pages.push({
        id: typeof pageRes.data.id === "string" && pageRes.data.id ? pageRes.data.id : leaf.id,
        title: typeof pageRes.data.name === "string" && pageRes.data.name ? pageRes.data.name : leaf.name,
        claims,
      });
    }
    return pages;
  } catch (err) {
    options.log?.("error", "hindsight curation fetch failed", {
      agent: options.agent ?? options.bank,
      bank: options.bank,
      latencyMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

export interface NightlyHindsightCurationOptions {
  roomsDir: string;
  resolveMemoryStore?: (roomDir: string) => Promise<Pick<AgentMemoryStore, "bootstrap"> | undefined>;
  openInbox?: (agent: string) => ProposalInbox;
  fetchPages?: (bank: string, agent: string) => Promise<CuratedPage[]>;
  configPath?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  log?: HindsightLog;
}

export interface NightlyCurationSummary {
  agentsProcessed: number;
  totalProposed: number;
  totalDuplicates: number;
  totalSkipped: number;
  totalConflicts: number;
}

/**
 * Nightly server job (#673): reads curated Hindsight pages for each agent room that
 * configures its own `anima-<agent>` bank (never project or other agents' banks)
 * and curates them into untrusted ProposalInbox entries.
 */
export async function runNightlyHindsightCuration(
  options: NightlyHindsightCurationOptions,
): Promise<NightlyCurationSummary> {
  const summary: NightlyCurationSummary = {
    agentsProcessed: 0,
    totalProposed: 0,
    totalDuplicates: 0,
    totalSkipped: 0,
    totalConflicts: 0,
  };

  let entries: Array<{ name: string; isDirectory: () => boolean }>;
  try {
    entries = await readdir(options.roomsDir, { withFileTypes: true });
  } catch {
    return summary;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === "staging") continue;
    const agent = entry.name;
    const roomDir = join(options.roomsDir, agent);
    const configPath = join(roomDir, "config.yaml");
    if (!existsSync(configPath)) continue;

    let bank: string | undefined;
    try {
      const config = loadRoomConfig(readFileSync(configPath, "utf-8"));
      if (config.memory?.hindsightBank === agentBank(agent)) {
        bank = config.memory.hindsightBank;
      }
    } catch {
      continue;
    }
    if (!bank) continue;

    try {
      const pages = options.fetchPages
        ? await options.fetchPages(bank, agent)
        : await fetchCuratedPagesFromHindsight({
          bank,
          agent,
          configPath: options.configPath,
          timeoutMs: options.timeoutMs,
          fetchFn: options.fetchFn,
          log: options.log,
        });
      if (pages.length === 0) continue;

      const store = await options.resolveMemoryStore?.(roomDir);
      const existingEntries = store ? await store.bootstrap({ maxEntries: 500 }) : [];
      const neuronContents = existingEntries.map((item) => item.content);

      const inbox = options.openInbox
        ? options.openInbox(agent)
        : new ProposalInbox(defaultProposalInboxDbPath(agent));
      let report: CurationReport;
      try {
        report = curateHindsightPages(pages, {
          agentId: agent,
          bank,
          inbox,
          neuronContents: () => neuronContents,
        });
      } finally {
        inbox.close();
      }
      summary.agentsProcessed++;
      summary.totalProposed += report.proposed;
      summary.totalDuplicates += report.duplicates;
      summary.totalSkipped += report.skipped;
      summary.totalConflicts += report.conflicts;
    } catch (err) {
      options.log?.("error", "nightly hindsight curation failed for agent", {
        agent,
        bank,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return summary;
}
