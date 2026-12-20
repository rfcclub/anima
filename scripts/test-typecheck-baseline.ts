#!/usr/bin/env bun
/**
 * Test typecheck ratchet: typechecks `__tests__/` and `test/`, which `bun run typecheck` does not see (#1112).
 *
 * `tsc --noEmit` is driven by `tsconfig.json`, whose `include` is `src/**` and the package sources. CI runs that same
 * command, so a type error that exists only in a test file is invisible to every required check, and `bun test` strips
 * the types instead of checking them. A test can then exercise a method its own declared surface says does not exist
 * and still go green.
 *
 * Turning the include on is not a switch-flip: `tsconfig.test.json` reports 386 pre-existing errors across 124 files
 * (stale fixtures against moved `src` types), so a plain check would be red on arrival and stay red. This script holds
 * the line instead. It compares the current output against `scripts/test-typecheck-baseline.json` and fails only when
 * an error appears that the baseline does not already account for. The 386 can then be burned down file by file,
 * with each fix lowering the baseline, and no new error can ride along unnoticed.
 *
 * Usage: bun scripts/test-typecheck-baseline.ts [--update] [--json]
 *   --update   rewrite the baseline from the current output (after removing errors, not to silence them)
 *   --json     print the comparison as JSON
 *
 * Exit code 0: no new errors. 1: at least one new error, or the baseline is stale-but-better and must be updated.
 * 2: the check itself could not run (tsc failed to start, wrong TypeScript version, unreadable baseline): never read
 * that as "clean".
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const ROOT = resolve(dirname(import.meta.dir), ".");
const CONFIG = "tsconfig.test.json";
const BASELINE = join("scripts", "test-typecheck-baseline.json");

/** Thrown when the check could not be performed. Treated as failure, never as "nothing found". */
class RatchetError extends Error {}

interface Diagnostic {
  file: string;
  line: number;
  code: string;
  message: string;
}

/** Counts keyed by `<relative path> <TS code>`. Keyed by code as well as file so an error cannot be traded for a different
 *  kind of error in the same file without the count moving; two errors of the same code in one file can still swap places,
 *  which is below the resolution of a baseline and is caught by review, not here. */
type Baseline = Record<string, number>;

interface BaselineFile {
  /** TypeScript version the baseline was generated with; counts are not comparable across versions. */
  typescript: string;
  /** Config it was generated from, so a change to the include set is visible rather than silently absorbed. */
  config: string;
  errors: Baseline;
}

/** The repository's own `tsc`, so the version checked is the one in `bun.lock` and never a downloaded one. */
function tscBin(): string {
  const bin = join(ROOT, "node_modules", ".bin", "tsc");
  if (!existsSync(bin)) throw new RatchetError(`${bin} is missing; run \`bun install\` so the pinned TypeScript is present.`);
  return bin;
}

function tsVersion(): string {
  const result = spawnSync(tscBin(), ["--version"], { cwd: ROOT, encoding: "utf8" });
  const text = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  const match = /Version (\S+)/.exec(text);
  if (match === null) throw new RatchetError(`could not read the TypeScript version from tsc --version:\n${text}`);
  return match[1];
}

function collect(): Diagnostic[] {
  if (!existsSync(join(ROOT, CONFIG))) throw new RatchetError(`${CONFIG} is missing; the ratchet has nothing to check.`);
  const result = spawnSync(tscBin(), ["--noEmit", "-p", CONFIG, "--pretty", "false"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error !== undefined) throw new RatchetError(`could not run tsc: ${result.error.message}`);
  const out = `${result.stdout ?? ""}${result.stderr ?? ""}`;

  const diagnostics: Diagnostic[] = [];
  for (const raw of out.split(/\r?\n/)) {
    const match = /^(.+?)\((\d+),(\d+)\): (error|warning) (TS\d+): (.*)$/.exec(raw);
    if (match === null) {
      // Global diagnostics (e.g. TS2688, TS6053) carry no file location; count them under a pseudo-file.
      const global = /^error (TS\d+): (.*)$/.exec(raw);
      if (global !== null) diagnostics.push({ file: "<global>", line: 0, code: global[1], message: global[2] });
      continue;
    }
    // tsc reports non-zero when it *finds* errors; that is normal here, so the exit code alone is not a failure signal.
    diagnostics.push({
      file: relative(ROOT, resolve(ROOT, match[1])).split("\\").join("/"),
      line: Number(match[2]),
      code: match[5],
      message: match[6],
    });
  }

  // An empty result with a non-zero exit means tsc itself failed (bad config, missing types): that is exit 2, not "clean".
  if (diagnostics.length === 0 && result.status !== 0) {
    throw new RatchetError(`tsc exited ${String(result.status)} without reporting a diagnostic:\n${out.slice(0, 4000)}`);
  }
  return diagnostics;
}

function count(diagnostics: Diagnostic[]): Baseline {
  const errors: Baseline = {};
  for (const diagnostic of diagnostics) {
    const key = `${diagnostic.file} ${diagnostic.code}`;
    errors[key] = (errors[key] ?? 0) + 1;
  }
  return errors;
}

function readBaseline(): BaselineFile {
  if (!existsSync(join(ROOT, BASELINE))) throw new RatchetError(`${BASELINE} is missing; run with --update to create it.`);
  let parsed: BaselineFile;
  try {
    parsed = JSON.parse(readFileSync(join(ROOT, BASELINE), "utf8")) as BaselineFile;
  } catch (error) {
    throw new RatchetError(`${BASELINE} could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof parsed.typescript !== "string" ||
    typeof parsed.config !== "string" ||
    typeof parsed.errors !== "object" || parsed.errors === null) {
    throw new RatchetError(`${BASELINE} is not in the expected shape (typescript, config, errors).`);
  }
  return parsed;
}

function writeBaselineFile(errors: Baseline, typescript: string): void {
  // Sorted so the file is diffable and stable: an unchanged tree must produce a byte-identical baseline.
  const sorted: Baseline = {};
  for (const key of Object.keys(errors).sort()) sorted[key] = errors[key];
  const body = `${JSON.stringify({ typescript, config: CONFIG, errors: sorted }, null, 2)}\n`;
  writeFileSync(join(ROOT, BASELINE), body);
}

function main(): number {
  const update = process.argv.includes("--update");
  const asJson = process.argv.includes("--json");

  const typescript = tsVersion();
  const diagnostics = collect();
  const current = count(diagnostics);

  if (update) {
    writeBaselineFile(current, typescript);
    const total = Object.values(current).reduce((sum, n) => sum + n, 0);
    process.stdout.write(`baseline written: ${total} errors across ${Object.keys(current).length} file/code pairs (TypeScript ${typescript})\n`);
    return 0;
  }

  const baseline = readBaseline();
  if (baseline.config !== CONFIG) {
    throw new RatchetError(
      `the baseline was generated from ${baseline.config}, but this script checks ${CONFIG}. ` +
        `The include set may differ: re-run with --update and treat any change as real.`,
    );
  }
  if (baseline.typescript !== typescript) {
    throw new RatchetError(
      `the baseline was generated with TypeScript ${baseline.typescript}, this tree has ${typescript}. ` +
        `Counts are not comparable across versions: re-run with --update and treat any change as real.`,
    );
  }

  const regressions: { key: string; baseline: number; current: number; sample: Diagnostic }[] = [];
  const fixed: { key: string; baseline: number; current: number }[] = [];
  const byKey = new Map<string, Diagnostic>();
  for (const diagnostic of diagnostics) byKey.set(`${diagnostic.file} ${diagnostic.code}`, diagnostic);

  for (const key of new Set([...Object.keys(baseline.errors), ...Object.keys(current)])) {
    const was = baseline.errors[key] ?? 0;
    const now = current[key] ?? 0;
    if (now > was) {
      const sample = byKey.get(key);
      if (sample === undefined) throw new RatchetError(`internal: no sample diagnostic for ${key}`);
      regressions.push({ key, baseline: was, current: now, sample });
    } else if (now < was) {
      fixed.push({ key, baseline: was, current: now });
    }
  }

  const before = Object.values(baseline.errors).reduce((sum, n) => sum + n, 0);
  const after = Object.values(current).reduce((sum, n) => sum + n, 0);

  if (asJson) {
    process.stdout.write(`${JSON.stringify({ baseline: before, current: after, regressions, fixed }, null, 2)}\n`);
  } else {
    for (const regression of regressions) {
      process.stdout.write(
        `new: ${regression.sample.file}(${regression.sample.line}): ${regression.sample.code}: ${regression.sample.message}\n` +
          `     ${regression.key}: ${regression.baseline} in baseline, ${regression.current} now\n`,
      );
    }
    for (const entry of fixed) {
      process.stdout.write(`fixed: ${entry.key}: ${entry.baseline} in baseline, ${entry.current} now\n`);
    }
    process.stdout.write(`test typecheck: ${after} errors, baseline ${before}\n`);
  }

  if (regressions.length > 0) {
    process.stdout.write(
      `\n${regressions.length} new file/code pair(s) of type error. Test sources are typechecked by this ratchet ` +
        `(#1112): fix them, or if a change genuinely moves an error rather than adding one, run --update and say so in the PR.\n`,
    );
    return 1;
  }
  if (fixed.length > 0) {
    process.stdout.write(
      `\n${fixed.length} pair(s) improved. Baseline is stale-but-better: run \`bun scripts/test-typecheck-baseline.ts --update\` ` +
        `to lock the improvement in, so the ratchet keeps its value.\n`,
    );
    return 1;
  }
  return 0;
}

try {
  process.exit(main());
} catch (error) {
  if (error instanceof RatchetError) {
    process.stderr.write(`test typecheck ratchet could not run: ${error.message}\n`);
    process.exit(2);
  }
  process.stderr.write(`test typecheck ratchet could not run: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(2);
}
