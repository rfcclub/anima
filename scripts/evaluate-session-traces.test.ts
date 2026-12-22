import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// evaluate-session-traces.sh is the decision layer over the pending session
// traces: it scores every pending trace against the criteria in GATES.md and
// then promotes it (EMBERS.md), prunes it, or leaves it pending when it is
// borderline. Every test runs the real script against a throwaway AGORA_ROOT.

const SCRIPT = join(import.meta.dir, "evaluate-session-traces.sh");
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const GATES = `# Kai gates

Criteria are one per line: \`- <metric> <op> <value>\`.

## gate: promote-to-embers

- words >= 20
- sections >= 2
- has_summary == 1
- has_decisions == 1
`;

const body = Array.from({ length: 20 }, (_, i) => `word${i}`).join(" ");
const passing = ["# Session trace", "## Summary", body, "## Decisions", "none"].join("\n") + "\n";
const borderline = ["# Partial", "## Summary", "too short", "## Decisions", "none"].join("\n") + "\n";
const failing = "# empty\nnothing much\n";

function fixture(gates: string | null = GATES) {
  const root = mkdtempSync(join(tmpdir(), "kai-traces-"));
  roots.push(root);
  const kai = join(root, "familia", "kai");
  const traces = join(kai, "session-traces");
  mkdirSync(traces, { recursive: true });
  if (gates !== null) writeFileSync(join(kai, "GATES.md"), gates);
  return { root, kai, traces };
}

function run(root: string, extraEnv: Record<string, string> = {}, args: string[] = []) {
  const result = Bun.spawnSync(["bash", SCRIPT, ...args], { env: { ...process.env, AGORA_ROOT: root, ...extraEnv } });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

function runOk(root: string, extraEnv: Record<string, string> = {}, args: string[] = []) {
  const result = run(root, extraEnv, args);
  if (result.code !== 0) throw new Error(result.err);
  return result;
}

function ledger(traces: string) {
  const file = join(traces, "evaluations.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { trace: string; outcome: string; score: number; criteria: number });
}

describe("evaluate-session-traces.sh", () => {
  test("scores pending traces against GATES.md and promotes, prunes or holds per the outcome", () => {
    const { root, kai, traces } = fixture();
    writeFileSync(join(traces, "passing.md"), passing);
    writeFileSync(join(traces, "failing.md"), failing);
    writeFileSync(join(traces, "borderline.md"), borderline);

    runOk(root);

    const embers = readFileSync(join(kai, "EMBERS.md"), "utf8");
    expect(embers).toContain("## passing");
    expect(embers).not.toContain("## failing");
    expect(embers).not.toContain("## borderline");

    // Promotion and pruning both clear the pending set; nothing is deleted.
    expect(readdirSync(traces).filter((name) => name.endsWith(".md"))).toEqual(["borderline.md"]);
    expect(readFileSync(join(traces, "promoted", "passing.md"), "utf8")).toBe(passing);
    expect(readFileSync(join(traces, "pruned", "failing.md"), "utf8")).toBe(failing);

    expect(ledger(traces).sort((a, b) => a.trace.localeCompare(b.trace))).toEqual([
      { trace: "borderline.md", outcome: "borderline", score: 3, criteria: 4 },
      { trace: "failing.md", outcome: "pruned", score: 0, criteria: 4 },
      { trace: "passing.md", outcome: "promoted", score: 4, criteria: 4 },
    ]);
  });

  test("the borderline ratio is pinned by the caller and defaults to three quarters", () => {
    const { root, traces } = fixture(GATES + "- words >= 500\n");
    writeFileSync(join(traces, "four-of-five.md"), passing);

    runOk(root);
    expect(ledger(traces)[0]).toMatchObject({ trace: "four-of-five.md", outcome: "borderline", score: 4, criteria: 5 });

    rmSync(join(traces, "evaluations.jsonl"));
    runOk(root, { KAI_BORDERLINE_RATIO: "0.9" });
    expect(ledger(traces)[0]).toMatchObject({ outcome: "pruned" });
    expect(existsSync(join(traces, "pruned", "four-of-five.md"))).toBe(true);
  });

  test("a second run is idempotent: EMBERS.md and the ledger are not written twice", () => {
    const { root, kai, traces } = fixture();
    writeFileSync(join(traces, "passing.md"), passing);
    runOk(root);
    const embers = readFileSync(join(kai, "EMBERS.md"), "utf8");

    runOk(root);
    expect(readFileSync(join(kai, "EMBERS.md"), "utf8")).toBe(embers);
    expect(ledger(traces)).toHaveLength(1);
  });

  test("a borderline trace is scored again on the next run and can still be promoted", () => {
    const { root, kai, traces } = fixture();
    const file = join(traces, "growing.md");
    writeFileSync(file, borderline);
    runOk(root);
    expect(ledger(traces)).toEqual([{ trace: "growing.md", outcome: "borderline", score: 3, criteria: 4 }]);
    expect(existsSync(file)).toBe(true);

    // The owner completes the trace; the next run promotes it without a second ledger line.
    writeFileSync(file, passing);
    runOk(root);
    expect(ledger(traces)).toEqual([{ trace: "growing.md", outcome: "promoted", score: 4, criteria: 4 }]);
    expect(readFileSync(join(kai, "EMBERS.md"), "utf8")).toContain("## growing");
    expect(existsSync(file)).toBe(false);
  });

  test("--dry-run reports the decisions and writes nothing", () => {
    const { root, kai, traces } = fixture();
    writeFileSync(join(traces, "passing.md"), passing);
    writeFileSync(join(traces, "failing.md"), failing);
    const before = readdirSync(traces).sort();

    const result = runOk(root, {}, ["--dry-run"]);
    expect(result.out).toContain("dry run");
    expect(readdirSync(traces).sort()).toEqual(before);
    expect(existsSync(join(kai, "EMBERS.md"))).toBe(false);
  });

  test("no GATES.md or no criteria fails without touching a single trace", () => {
    for (const gates of [null, "# Kai gates\n\nno criteria here\n"]) {
      const { root, kai, traces } = fixture(gates);
      writeFileSync(join(traces, "passing.md"), passing);

      const result = run(root);
      expect(result.code).not.toBe(0);
      expect(result.err).toContain("GATES.md");
      expect(readdirSync(traces)).toEqual(["passing.md"]);
      expect(existsSync(join(kai, "EMBERS.md"))).toBe(false);
    }
  });

  test("--help prints the full header and exits without scoring", () => {
    const { root } = fixture();
    const result = runOk(root, {}, ["--help"]);
    expect(result.out).toContain("Usage: evaluate-session-traces.sh [--dry-run]");
    expect(result.out).toContain("Exit codes:");
    expect(result.out).not.toContain("set -euo");
  });

  test("a malformed criterion fails before any trace is touched", () => {
    const malformed = [
      "- words >= apples",   // non-numeric expected value
      "- words >= 2O",       // typo'd letter O
      "- words >= ",         // missing value
      "- grok >= 1",         // unknown metric
      "- words => 1",        // unknown operator
      "- words >= 1 2",      // trailing junk
    ];
    for (const criterion of malformed) {
      const { root, kai, traces } = fixture(`# Kai gates\n\n${criterion}\n`);
      writeFileSync(join(traces, "passing.md"), passing);

      const result = run(root);
      expect(result.code).not.toBe(0);
      expect(result.err).toContain("GATES.md");
      expect(readdirSync(traces)).toEqual(["passing.md"]);
      expect(existsSync(join(kai, "EMBERS.md"))).toBe(false);
    }
  });

  test("a final criterion without a trailing newline is still enforced", () => {
    const { root, kai, traces } = fixture("- words >= 1\n- words >= 100");
    writeFileSync(join(traces, "short.md"), passing);

    runOk(root);
    // The failing final gate is enforced: the trace is pruned, not promoted.
    expect(existsSync(join(kai, "EMBERS.md"))).toBe(false);
    expect(ledger(traces)).toEqual([{ trace: "short.md", outcome: "pruned", score: 1, criteria: 2 }]);
    expect(existsSync(join(traces, "pruned", "short.md"))).toBe(true);
  });

  test("KAI_MIN_CRITERIA below one is rejected", () => {
    const { root, kai, traces } = fixture("# Kai gates\n\nno criteria here\n");
    writeFileSync(join(traces, "passing.md"), passing);

    const result = run(root, { KAI_MIN_CRITERIA: "0" });
    expect(result.code).not.toBe(0);
    expect(readdirSync(traces)).toEqual(["passing.md"]);
    expect(existsSync(join(kai, "EMBERS.md"))).toBe(false);
  });

  test("has_<term> matches the term literally, not as a regex", () => {
    const { root, kai, traces } = fixture("# Kai gates\n\n- has_. == 1\n");
    writeFileSync(join(traces, "plain.md"), "# Trace\n\n## Summary\n\ntext\n");

    runOk(root);
    // `has_.` is a literal term: it matches no heading, so the trace is pruned.
    expect(existsSync(join(kai, "EMBERS.md"))).toBe(false);
    expect(existsSync(join(traces, "pruned", "plain.md"))).toBe(true);

    // The literal term still matches a heading that contains it, case-insensitively.
    const literal = fixture("# Kai gates\n\n- has_summary == 1\n");
    writeFileSync(join(literal.traces, "headed.md"), "# Trace\n\n## SUMMARY\n\nno\n");
    runOk(literal.root);
    expect(readFileSync(join(literal.kai, "EMBERS.md"), "utf8")).toContain("## headed");
  });

  test("an unreadable trace fails instead of scoring zero", () => {
    const { root, kai, traces } = fixture();
    writeFileSync(join(traces, "good.md"), passing);
    // A broken symlink is never a readable regular file.
    Bun.spawnSync(["ln", "-s", "/nonexistent-trace-target", join(traces, "broken.md")]);

    const result = run(root);
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("unreadable trace");
    expect(readdirSync(traces).sort()).toEqual(["broken.md", "good.md"]);
    expect(existsSync(join(kai, "EMBERS.md"))).toBe(false);
    expect(existsSync(join(traces, "evaluations.jsonl"))).toBe(false);
  });

  test("name collisions never overwrite an earlier promoted or pruned trace", () => {
    const { root, kai, traces } = fixture();
    mkdirSync(join(traces, "promoted"), { recursive: true });
    mkdirSync(join(traces, "pruned"), { recursive: true });
    const oldPromoted = "old promoted content\n";
    const oldPruned = "old pruned content\n";
    writeFileSync(join(traces, "promoted", "same.md"), oldPromoted);
    writeFileSync(join(traces, "pruned", "same.md"), oldPruned);

    writeFileSync(join(traces, "same.md"), passing);
    runOk(root);
    expect(readFileSync(join(traces, "promoted", "same.md"), "utf8")).toBe(oldPromoted);
    expect(readFileSync(join(traces, "promoted", "same~1.md"), "utf8")).toBe(passing);
    expect(readFileSync(join(kai, "EMBERS.md"), "utf8")).toContain("## same~1");

    writeFileSync(join(traces, "same.md"), failing);
    const second = runOk(root);
    expect(second.out).toContain("same.md");
    expect(readFileSync(join(traces, "pruned", "same.md"), "utf8")).toBe(oldPruned);
    expect(readFileSync(join(traces, "pruned", "same~1.md"), "utf8")).toBe(failing);
  });

  test("quotes and backslashes in a trace name keep the ledger valid JSONL", () => {
    const { root, traces } = fixture("# Kai gates\n\n- words >= 1\n");
    const names = ['trace"x.md', "back\\slash.md"];
    for (const name of names) writeFileSync(join(traces, name), passing + "\n");

    runOk(root);
    const entries = ledger(traces);
    expect(entries.map((entry) => entry.trace).sort()).toEqual([...names].sort());
    expect(entries.every((entry) => entry.outcome === "promoted")).toBe(true);

    // A re-scored trace keeps one escaped line instead of accumulating duplicates.
    const held = fixture("# Kai gates\n\n- words >= 1\n- sections >= 1\n- has_hello == 1\n- words >= 100\n");
    writeFileSync(join(held.traces, 'q"uote.md'), "## hello\ntwo three\n");
    runOk(held.root);
    runOk(held.root);
    expect(ledger(held.traces)).toEqual([{ trace: 'q"uote.md', outcome: "borderline", score: 3, criteria: 4 }]);
  });

  // Both permission-based cases need a non-root user: root bypasses the mode bits.
  const notRoot = process.getuid?.() !== 0;

  test.skipIf(!notRoot)("a failed embers write leaves the trace pending so the promotion is not lost", () => {
    const { root, kai, traces } = fixture("# Kai gates\n\n- words >= 1\n");
    writeFileSync(join(traces, "p.md"), passing);

    // An existing read-only embers file makes the append fail after scoring.
    const embers = join(kai, "EMBERS.md");
    const existing = "# EMBERS\n\nearlier promotion\n";
    writeFileSync(embers, existing);
    chmodSync(embers, 0o444);
    try {
      const result = run(root);
      expect(result.code).not.toBe(0);

      // Nothing was relocated: the trace is still pending, so the next run retries
      // instead of the promotion disappearing.
      expect(readdirSync(traces).filter((name) => name.endsWith(".md"))).toEqual(["p.md"]);
      expect(existsSync(join(traces, "promoted", "p.md"))).toBe(false);
      expect(readFileSync(embers, "utf8")).toBe(existing);
    } finally {
      chmodSync(embers, 0o644);
    }

    const retry = runOk(root);
    expect(retry.out).toContain("promoted=1");
    expect(readFileSync(embers, "utf8")).toContain("## p");
    expect(ledger(traces)).toEqual([{ trace: "p.md", outcome: "promoted", score: 1, criteria: 1 }]);
  });

  test.skipIf(!notRoot)("an unreadable ledger aborts the run instead of wiping its history", () => {
    const { root, kai, traces } = fixture("# Kai gates\n\n- words >= 1\n");
    const ledgerFile = join(traces, "evaluations.jsonl");
    const existing = '{"trace":"old.md","outcome":"promoted","score":1,"criteria":1}\n';
    writeFileSync(ledgerFile, existing);
    chmodSync(ledgerFile, 0o000);
    writeFileSync(join(traces, "p.md"), passing);

    let result;
    try {
      result = run(root);
    } finally {
      chmodSync(ledgerFile, 0o644);
    }
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("ledger");
    // The prior history survives: a grep failure never truncates the ledger.
    expect(readFileSync(ledgerFile, "utf8")).toBe(existing);
    expect(existsSync(join(kai, "EMBERS.md"))).toBe(false);
  });

  test("a trace promoted under a suffixed name keeps one ledger line", () => {
    const { root, kai, traces } = fixture();
    mkdirSync(join(traces, "promoted"), { recursive: true });
    writeFileSync(join(traces, "promoted", "t.md"), "earlier promotion\n");
    const file = join(traces, "t.md");

    // Pruned first...
    writeFileSync(file, failing);
    runOk(root);
    expect(ledger(traces)).toEqual([{ trace: "t.md", outcome: "pruned", score: 0, criteria: 4 }]);

    // ...then completed and promoted as t~1.md: the ledger line is replaced, not duplicated.
    writeFileSync(file, passing);
    runOk(root);
    expect(readFileSync(join(kai, "EMBERS.md"), "utf8")).toContain("## t~1");
    expect(ledger(traces)).toEqual([{ trace: "t.md", outcome: "promoted", score: 4, criteria: 4 }]);
  });

  test("KAI_BORDERLINE_RATIO above one is rejected", () => {
    const { root, traces } = fixture("# Kai gates\n\n- words >= 1\n- words >= 500\n");
    writeFileSync(join(traces, "p.md"), passing);

    const result = run(root, { KAI_BORDERLINE_RATIO: "1.5" });
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("KAI_BORDERLINE_RATIO");
    expect(readdirSync(traces)).toEqual(["p.md"]);
    expect(existsSync(join(traces, "evaluations.jsonl"))).toBe(false);
  });

  test("control bytes in a trace name keep the ledger valid JSONL", () => {
    const { root, traces } = fixture("# Kai gates\n\n- words >= 1\n");
    const name = "bad\x01vt\x0bname.md";
    writeFileSync(join(traces, name), passing);

    runOk(root);
    // A strict parse of every line must succeed: no raw C0 bytes in the JSON string.
    const entries = ledger(traces);
    expect(entries).toEqual([{ trace: name, outcome: "promoted", score: 1, criteria: 1 }]);
    expect(readFileSync(join(traces, "evaluations.jsonl"), "utf8")).toContain("\\u000b");
  });

  test("an empty pending set is a no-op success", () => {
    const { root, kai, traces } = fixture();
    expect(run(root).code).toBe(0);
    expect(existsSync(join(kai, "EMBERS.md"))).toBe(false);
    expect(existsSync(join(traces, "evaluations.jsonl"))).toBe(false);
  });
});
