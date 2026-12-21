/**
 * Runs the worker-pool pilot tests and prints the evidence bundle (rfcclub/anima#375).
 *
 *   bun scripts/pair-evidence.ts [--gate name=PASS|WARN|BLOCK[:note]]... [--out file.md]
 *
 * Gate verdicts are copied from the flags as given; without a flag none is recorded.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PILOT_TEST_FILE, buildEvidence, parseJunit, renderEvidence, type GateVerdict, type GateVerdictValue } from "../src/pair/evidence";

function git(...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString().trim()}`);
  return result.stdout.toString().trim();
}

const gates: GateVerdict[] = [];
let out: string | undefined;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--gate") {
    const [gate, rest = ""] = (argv[++i] ?? "").split("=");
    const [verdict, ...note] = rest.split(":");
    gates.push({ gate: gate!, verdict: verdict as GateVerdictValue, ...(note.length ? { note: note.join(":") } : {}) });
  } else if (argv[i] === "--out") {
    out = argv[++i];
  } else {
    throw new Error(`unknown argument: ${argv[i]}`);
  }
}

const dir = mkdtempSync(join(tmpdir(), "anima-pair-evidence-"));
try {
  const junit = join(dir, "junit.xml");
  const command = `bun test ${PILOT_TEST_FILE} --reporter=junit --reporter-outfile=${"<junit.xml>"}`;
  const run = Bun.spawnSync(["bun", "test", PILOT_TEST_FILE, "--reporter=junit", `--reporter-outfile=${junit}`], {
    stdout: "pipe", stderr: "pipe",
  });
  const bundle = buildEvidence({
    commit: git("rev-parse", "HEAD"),
    dirty: git("status", "--porcelain").length > 0,
    command,
    testCases: parseJunit(readFileSync(junit, "utf8")),
    gates,
    limitations: run.exitCode === 0 ? [] : [`The test command exited ${run.exitCode}.`],
  });
  const text = renderEvidence(bundle);
  if (out) writeFileSync(out, text);
  else console.log(text);
  process.exitCode = bundle.checks.every((c) => c.outcome === "pass") && run.exitCode === 0 ? 0 : 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
