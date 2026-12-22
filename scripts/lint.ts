#!/usr/bin/env bun
// Import-boundary and provider-literal lint. Rules: lint/rules.json. Baseline: lint/baseline.json.
// Usage: bun scripts/lint.ts [--update-baseline]
import { Glob } from "bun";
import { dirname, join, relative, resolve } from "node:path";

export type Violation = { file: string; rule: string; detail: string };
type Baseline = Record<string, Record<string, number>>; // rule -> file -> count

const ROOT = resolve(import.meta.dir, "..");
const rules = JSON.parse(await Bun.file(join(ROOT, "lint/rules.json")).text());

export const isTestFile = (f: string) => /\.test\.tsx?$/.test(f) || f.includes("/__tests__/");

function under(file: string, pattern: string): boolean {
  const re = new RegExp("^" + pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]+"));
  return re.test(file);
}

export function checkFile(file: string, source: string, r = rules): Violation[] {
  if (isTestFile(file)) return [];
  const out: Violation[] = [];
  const r1 = r.R1;
  if (file.startsWith(r1.fromDir) && !r1.ignoreSourceUnder.some((p: string) => under(file, p))) {
    const loader = file.endsWith("x") ? "tsx" : "ts";
    for (const imp of new Bun.Transpiler({ loader }).scanImports(source)) {
      if (!imp.path.startsWith(".")) continue;
      const target = relative(ROOT, resolve(ROOT, dirname(file), imp.path)).split("\\").join("/") + "/";
      if (r1.forbiddenTargets.some((t: string) => target.startsWith(t)))
        out.push({ file, rule: "R1", detail: `value import of ${imp.path}. ${r1.fix}` });
    }
  }
  const r2 = r.R2;
  if (!r2.allowedUnder.some((p: string) => file.startsWith(p))) {
    for (const host of r2.hosts) {
      if (source.includes(host)) out.push({ file, rule: "R2", detail: `provider host ${host}. ${r2.fix}` });
    }
  }
  return out;
}

export function compare(violations: Violation[], baseline: Baseline): string[] {
  const counts: Baseline = {};
  for (const v of violations) {
    counts[v.rule] ??= {};
    counts[v.rule]![v.file] = (counts[v.rule]![v.file] ?? 0) + 1;
  }
  const errors: string[] = [];
  for (const v of violations) {
    const allowed = baseline[v.rule]?.[v.file] ?? 0;
    if ((counts[v.rule]![v.file] ?? 0) > allowed) errors.push(`${v.file}: ${v.rule} (${rules[v.rule].title}): ${v.detail}`);
  }
  for (const [rule, files] of Object.entries(baseline))
    for (const [file, n] of Object.entries(files))
      if ((counts[rule]?.[file] ?? 0) < n)
        errors.push(`${file}: ${rule} baseline lists ${n} but found ${counts[rule]?.[file] ?? 0}. Lower or remove the entry in lint/baseline.json.`);
  return [...new Set(errors)];
}

async function main() {
  const violations: Violation[] = [];
  for await (const f of new Glob("src/**/*.{ts,tsx}").scan({ cwd: ROOT })) {
    violations.push(...checkFile(f, await Bun.file(join(ROOT, f)).text()));
  }
  const baselinePath = join(ROOT, "lint/baseline.json");
  if (process.argv.includes("--update-baseline")) {
    const b: Baseline = {};
    for (const v of violations) {
      b[v.rule] ??= {};
      b[v.rule]![v.file] = (b[v.rule]![v.file] ?? 0) + 1;
    }
    await Bun.write(baselinePath, JSON.stringify(b, null, 2) + "\n");
    console.log(`baseline written: ${violations.length} violations`);
    return;
  }
  const baseline: Baseline = JSON.parse(await Bun.file(baselinePath).text());
  const errors = compare(violations, baseline);
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exit(1);
  }
  console.log(`lint ok (${violations.length} baselined violations)`);
}

if (import.meta.main) await main();
