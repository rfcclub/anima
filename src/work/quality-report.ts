/**
 * Work-loop quality report (#638). Read-only: opens work.db read-only and calls `gh` for reads only.
 * Missing data is reported as "unknown", never guessed.
 */
import { Database } from "bun:sqlite";

export const DEFINITIONS = {
  blocked: "a work whose state is 'blocked' in work.db; reasons are the blocked_reason column (null = unknown)",
  reverted:
    "a merged PR is reverted when another PR merged in the period has a title starting 'Revert' and its title or body names the PR as #N or by its URL",
  reviewRound: "one GitHub review on the PR with state CHANGES_REQUESTED",
  period: "works with updated_at inside the period; PRs with mergedAt inside the period",
};

export interface PrInfo {
  number: number;
  title: string;
  body: string;
  author: string;
  mergedAt: string;
  url: string;
}

/** Runs `gh <args>` and returns parsed JSON; throws when gh fails. */
export type GhRunner = (args: string[]) => Promise<unknown>;

export interface GithubPart {
  status: "ok" | "unknown";
  reason?: string;
  mergedPrs?: Array<{ number: number; title: string; reverted: boolean; revertedBy: number[]; reviewRounds: number | "unknown" }>;
}

export interface QualityReport {
  period: { since: string; until: string; days: number };
  sources: string[];
  definitions: typeof DEFINITIONS;
  works: {
    status: "ok" | "unknown";
    reason?: string;
    byState?: Record<string, number>;
    blockedReasons?: Array<{ reason: string; count: number }>;
    medianSessionsAccepted?: number | "unknown";
    medianExecMsAccepted?: number | "unknown";
  };
  github: GithubPart;
}

export function median(values: number[]): number | "unknown" {
  if (values.length === 0) return "unknown";
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export function readWorks(dbPath: string, sinceIso: string, untilIso: string): QualityReport["works"] {
  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true });
    const rows = db
      .query("SELECT state, blocked_reason, sessions_used, exec_ms_used FROM works WHERE updated_at >= ? AND updated_at <= ?")
      .all(sinceIso, untilIso) as Array<{ state: string; blocked_reason: string | null; sessions_used: number; exec_ms_used: number }>;
    const byState: Record<string, number> = {};
    const reasons = new Map<string, number>();
    for (const r of rows) {
      byState[r.state] = (byState[r.state] ?? 0) + 1;
      if (r.state === "blocked") {
        const k = r.blocked_reason?.trim() || "unknown";
        reasons.set(k, (reasons.get(k) ?? 0) + 1);
      }
    }
    const accepted = rows.filter((r) => r.state === "accepted");
    return {
      status: "ok",
      byState,
      blockedReasons: [...reasons].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)).slice(0, 10),
      medianSessionsAccepted: median(accepted.map((r) => r.sessions_used)),
      medianExecMsAccepted: median(accepted.map((r) => r.exec_ms_used)),
    };
  } catch (err) {
    return { status: "unknown", reason: `work.db unreadable: ${(err as Error).message}` };
  } finally {
    db?.close();
  }
}

export function namesPr(revert: PrInfo, target: PrInfo): boolean {
  if (!/^revert/i.test(revert.title.trim())) return false;
  if (revert.number === target.number) return false;
  const text = `${revert.title}\n${revert.body ?? ""}`;
  if (target.url && new RegExp(`${target.url.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}(?!\\d)`).test(text)) return true;
  const repo = /github\.com\/([^/]+\/[^/]+)\/pull\//.exec(target.url ?? "")?.[1];
  if (repo && new RegExp(`(?<![\\w/.-])${repo.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}#${target.number}(?!\\d)`).test(text)) return true;
  return new RegExp(`(?<![\\w/])#${target.number}(?!\\d)`).test(text);
}

export async function readGithub(opts: {
  repo: string;
  sinceIso: string;
  untilIso: string;
  authors: string[];
  knownPrNumbers: number[];
  gh: GhRunner;
}): Promise<GithubPart> {
  try {
    const raw = (await opts.gh([
      "pr", "list", "--repo", opts.repo, "--state", "merged", "--limit", "500",
      "--search", `merged:>=${opts.sinceIso.slice(0, 10)}`,
      "--json", "number,title,body,author,mergedAt,url",
    ])) as Array<{ number: number; title: string; body?: string; author?: { login?: string }; mergedAt: string; url: string }>;
    const prs: PrInfo[] = raw
      .map((p) => ({ number: p.number, title: p.title, body: p.body ?? "", author: p.author?.login ?? "unknown", mergedAt: p.mergedAt, url: p.url }))
      .filter((p) => p.mergedAt >= opts.sinceIso && p.mergedAt <= opts.untilIso);
    const mine = prs.filter((p) => opts.authors.includes(p.author) || opts.knownPrNumbers.includes(p.number));
    const out: NonNullable<GithubPart["mergedPrs"]> = [];
    for (const pr of mine) {
      const revertedBy = prs.filter((o) => namesPr(o, pr)).map((o) => o.number);
      const reviews = (await opts.gh(["api", `repos/${opts.repo}/pulls/${pr.number}/reviews`, "--paginate"])) as Array<{ state: string }>;
      out.push({
        number: pr.number,
        title: pr.title,
        reverted: revertedBy.length > 0,
        revertedBy,
        reviewRounds: reviews.filter((r) => r.state === "CHANGES_REQUESTED").length,
      });
    }
    return { status: "ok", mergedPrs: out };
  } catch (err) {
    return { status: "unknown", reason: `GitHub unreachable: ${(err as Error).message}` };
  }
}

export async function buildReport(opts: {
  dbPath: string;
  repo: string;
  days: number;
  now?: Date;
  authors: string[];
  gh: GhRunner;
}): Promise<QualityReport> {
  const until = opts.now ?? new Date();
  const since = new Date(until.getTime() - opts.days * 86_400_000);
  const sinceIso = since.toISOString();
  const untilIso = until.toISOString();
  const works = readWorks(opts.dbPath, sinceIso, untilIso);
  let known: number[] = [];
  try {
    const db = new Database(opts.dbPath, { readonly: true });
    known = (db.query("SELECT pr_number FROM works WHERE state = 'accepted' AND pr_number IS NOT NULL").all() as Array<{ pr_number: number }>).map((r) => r.pr_number);
    db.close();
  } catch {}
  const github = await readGithub({ repo: opts.repo, sinceIso, untilIso, authors: opts.authors, knownPrNumbers: known, gh: opts.gh });
  return {
    period: { since: sinceIso, until: untilIso, days: opts.days },
    sources: [`work.db (read-only): ${opts.dbPath}`, `gh CLI: ${opts.repo}`],
    definitions: DEFINITIONS,
    works,
    github,
  };
}

export function renderText(r: QualityReport): string {
  const L: string[] = [];
  L.push(`Work-loop quality report, ${r.period.since} to ${r.period.until} (${r.period.days} days)`);
  L.push(`Sources: ${r.sources.join("; ")}`);
  L.push("Definitions:");
  for (const [k, v] of Object.entries(r.definitions)) L.push(`  ${k}: ${v}`);
  L.push("", "Works by state:");
  if (r.works.status === "ok") {
    const states = Object.entries(r.works.byState ?? {});
    if (states.length === 0) L.push("  (none in period)");
    for (const [s, n] of states) L.push(`  ${s}: ${n}`);
    L.push("Top blocked reasons:");
    for (const b of r.works.blockedReasons ?? []) L.push(`  ${b.count} x ${b.reason}`);
    L.push(`Median sessions per accepted work: ${r.works.medianSessionsAccepted}`);
    L.push(`Median exec ms per accepted work: ${r.works.medianExecMsAccepted}`);
  } else L.push(`  unknown (${r.works.reason})`);
  L.push("", "Merged work-loop PRs:");
  if (r.github.status === "ok") {
    const prs = r.github.mergedPrs ?? [];
    L.push(`  merged: ${prs.length}, reverted: ${prs.filter((p) => p.reverted).length}`);
    for (const p of prs) L.push(`  #${p.number} review rounds: ${p.reviewRounds}, reverted: ${p.reverted ? `yes (by ${p.revertedBy.map((n) => `#${n}`).join(", ")})` : "no"}  ${p.title}`);
  } else L.push(`  unknown (${r.github.reason})`);
  return L.join("\n");
}

export const defaultGh: GhRunner = async (args) => {
  const proc = Bun.spawn(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(err.trim() || `gh exited ${code}`);
  const text = out.trim();
  if (text === "") return [];
  try {
    return JSON.parse(text) ?? [];
  } catch {
    // `gh api --paginate` prints one JSON array per page; merge them only when whole-text parsing fails.
    return JSON.parse(text.replace(/\]\s*\[/g, ",")) ?? [];
  }
};
