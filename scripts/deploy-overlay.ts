#!/usr/bin/env bun
/**
 * Private overlay for deploying the public default branch.
 *
 * The overlay lives outside every repository, at the directory named by
 * ANIMA_OVERLAY_DIR. Expected contents:
 *   colony.json   the real roster
 *   mapping.json  {"<placeholder>": "<real>"} applied to a COPY of the source
 *   files/        optional extra identity files, copied over the copy as-is
 * Nothing from the overlay is printed or logged; only file counts are.
 *
 * Subcommands (used by deploy.sh):
 *   stage <src> <dest> [overlay]  copy the source and apply the overlay
 *   check-roster <build> <live>   refuse a roster that differs from the live one
 *   verify <repo> <deployed>      print the deployed commit and the branch head
 *   log <file> k=v ...            append a work-log entry
 */
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type Mapping = Record<string, string>;

/** Replaces every placeholder with its real value; longest placeholder first so a short one never splits a long one. */
export function applyMapping(text: string, mapping: Mapping): string {
  const keys = Object.keys(mapping).filter((k) => k.length > 0).sort((a, b) => b.length - a.length);
  if (keys.length === 0) return text;
  const pattern = new RegExp(keys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  return text.replace(pattern, (m) => mapping[m] as string);
}

/** Fails closed: a mapping that is not a flat string-to-string object is rejected. */
export function parseMapping(raw: string): Mapping {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("overlay mapping must be a JSON object");
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v !== "string") throw new Error(`overlay mapping value for "${k}" must be a string`);
  }
  return parsed as Mapping;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function rostersEqual(a: string, b: string): boolean {
  return canonical(JSON.parse(a)) === canonical(JSON.parse(b));
}

export interface RosterDecision {
  ok: boolean;
  reason: string;
}

/**
 * Decides whether a deploy may copy the build roster over the runtime one.
 * `live` is null on a first install. Any difference stops the deploy unless
 * the operator allowed a roster change; with no overlay the message names the cause.
 */
export function decideRoster(build: string, live: string | null, overlayConfigured: boolean, allowChange: boolean): RosterDecision {
  if (live === null) return { ok: true, reason: "no runtime roster yet" };
  let same: boolean;
  try {
    same = rostersEqual(build, live);
  } catch {
    return { ok: false, reason: "roster is ambiguous: a roster file is not valid JSON" };
  }
  if (same) return { ok: true, reason: "roster unchanged" };
  if (!overlayConfigured) {
    return {
      ok: false,
      reason:
        "the build roster differs from the runtime roster and no private overlay is configured (set ANIMA_OVERLAY_DIR); building the public branch would replace the real roster with placeholder data",
    };
  }
  if (allowChange) return { ok: true, reason: "roster change allowed by ANIMA_ALLOW_ROSTER_CHANGE=1" };
  return { ok: false, reason: "the overlay roster differs from the runtime roster; check the overlay or set ANIMA_ALLOW_ROSTER_CHANGE=1" };
}

const SKIP_DIRS = new Set([".git", "node_modules"]);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (st.isFile()) out.push(p);
  }
  return out;
}

function isText(buf: Buffer): boolean {
  return !buf.subarray(0, 8000).includes(0);
}

/** Copies the source, applies the mapping to text files, then lays the overlay files on top. Returns the rewritten file count. */
export function stage(src: string, dest: string, overlayDir: string): number {
  const mappingPath = join(overlayDir, "mapping.json");
  const rosterPath = join(overlayDir, "colony.json");
  if (!overlayDir || !existsSync(mappingPath) || !existsSync(rosterPath)) {
    throw new Error("overlay is incomplete: colony.json and mapping.json are required");
  }
  const mapping = parseMapping(readFileSync(mappingPath, "utf8"));
  cpSync(src, dest, {
    recursive: true,
    filter: (p) => !p.split("/").includes(".git") && !p.split("/").includes("node_modules"),
  });
  let changed = 0;
  for (const file of walk(dest)) {
    const buf = readFileSync(file);
    if (!isText(buf)) continue;
    const before = buf.toString("utf8");
    const after = applyMapping(before, mapping);
    if (after !== before) {
      writeFileSync(file, after);
      changed++;
    }
  }
  const filesDir = join(overlayDir, "files");
  if (existsSync(filesDir)) cpSync(filesDir, dest, { recursive: true });
  mkdirSync(join(dest, "data"), { recursive: true });
  copyFileSync(rosterPath, join(dest, "data", "colony.json"));
  return changed;
}

/**
 * The staged copy has no node_modules, so workspace packages do not resolve from it. Installing inside the copy
 * also makes the workspace links point at the copy (with the mapping applied), not at the original source.
 */
export function installStage(dest: string): void {
  const p = Bun.spawnSync([process.execPath, "install"], { cwd: dest, stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`bun install failed in the staged copy: ${p.stderr.toString().trim().slice(-400)}`);
}

export function formatLogEntry(f: Record<string, string>): string {
  const order = ["time", "commit", "version", "why", "evidence", "undo"];
  return `## ${f.time ?? ""}\n${order.map((k) => `- ${k}: ${f[k] ?? ""}`).join("\n")}\n\n`;
}

function git(repo: string, args: string[]): string {
  const p = Bun.spawnSync(["git", "-C", repo, ...args]);
  return p.exitCode === 0 ? p.stdout.toString().trim() : "";
}

export function branchHead(repo: string): { ref: string; sha: string } {
  const ref = git(repo, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]) || "origin/master";
  return { ref, sha: git(repo, ["rev-parse", ref]) || "unknown" };
}

if (import.meta.main) {
  const [cmd, ...a] = process.argv.slice(2);
  try {
    if (cmd === "stage") {
      const n = stage(a[0]!, a[1]!, a[2] ?? Bun.env.ANIMA_OVERLAY_DIR ?? "");
      installStage(a[1]!);
      console.log(`  ✓ overlay applied to a copy (${n} file(s) rewritten)`);
    } else if (cmd === "check-roster") {
      const [build, live] = a as [string, string];
      const d = decideRoster(
        readFileSync(build, "utf8"),
        existsSync(live) ? readFileSync(live, "utf8") : null,
        !!Bun.env.ANIMA_OVERLAY_DIR,
        Bun.env.ANIMA_ALLOW_ROSTER_CHANGE === "1",
      );
      if (!d.ok) {
        console.error(`refusing to deploy: ${d.reason}`);
        process.exit(1);
      }
      console.log(`  ✓ ${d.reason}`);
    } else if (cmd === "verify") {
      const head = branchHead(a[0]!);
      console.log(`  deployed commit: ${a[1]}`);
      console.log(`  ${head.ref} head: ${head.sha}`);
      console.log(a[1] === head.sha ? "  ✓ deployed commit equals the branch head" : "  ⚠ deployed commit differs from the branch head");
    } else if (cmd === "log") {
      const fields = Object.fromEntries(a.slice(1).map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]));
      mkdirSync(dirname(a[0]!), { recursive: true });
      appendFileSync(a[0]!, formatLogEntry(fields));
    } else {
      console.error("usage: deploy-overlay.ts stage|check-roster|verify|log ...");
      process.exit(2);
    }
  } catch (e) {
    console.error(`deploy overlay failed: ${(e as Error).message}`);
    process.exit(1);
  }
}
