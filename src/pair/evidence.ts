/**
 * Evidence bundle for the worker-pool pilot (rfcclub/anima#375).
 *
 * The bundle ties each claimed check to one commit, one command and the outcome read from that command's JUnit
 * output. A claim whose test did not run is `not-run`, never `pass`. Each check declares whether it exercises a real
 * runtime or a controlled fake, so a reader can tell them apart. Gate verdicts are recorded as given and default to
 * `not-recorded`; the bundle never invents or upgrades one. Coverage numbers are deliberately absent: a test result
 * is not coverage.
 */

export type CheckKind = "real-runtime" | "controlled-fake" | "mixed";

export interface PilotCheck {
  /** Tag at the start of the test name, e.g. `WP-1` matches `[WP-1] ...`. */
  id: string;
  claim: string;
  kind: CheckKind;
  /** What the check does not show. */
  limit: string;
}

export const PILOT_TEST_FILE = "__tests__/pair/worker-pool.test.ts";

export const PILOT_CHECKS: readonly PilotCheck[] = [
  {
    id: "WP-1", kind: "controlled-fake",
    claim: "No slot is assigned to two sessions, and a work holds at most one slot, under interleaved reserve calls.",
    limit: "Single-threaded in-process pool; several host processes sharing one pool are not covered.",
  },
  {
    id: "WP-2", kind: "controlled-fake",
    claim: "A full pool mints no session id and leaves the waiting work's record and the pool state unchanged.",
    limit: "The waiting work is a frozen record; a caller that mutates its own record is out of scope.",
  },
  {
    id: "WP-3", kind: "controlled-fake",
    claim: "Release without proof, or with a proof for another slot, session or an unknown evidence kind, does not free the slot.",
    limit: "The pool checks the proof's shape, not that it was observed; only proveCessation (WP-6) observes a process.",
  },
  {
    id: "WP-4", kind: "controlled-fake",
    claim: "A crashed worker's slot is not reused until a positive cessation proof is released against it.",
    limit: "Crash is signalled by the caller through markCrashed; detecting the crash is not part of this slice.",
  },
  {
    id: "WP-5", kind: "controlled-fake",
    claim: "After a simulated restart, every previously held slot is unproven and out of service until proven; a bad snapshot is refused.",
    limit: "Restart is simulated by a snapshot round trip; no durable store or real host restart is exercised.",
  },
  {
    id: "WP-6", kind: "real-runtime",
    claim: "proveCessation withholds proof while any process-group member lives or on timeout, and grants it after exit.",
    limit: "Uses real POSIX processes started with sh; no `low` binary and no VM. Skipped where sh is missing.",
  },
  {
    id: "WP-7", kind: "mixed",
    claim: "A resumed session gets a fresh HOME without the prior readiness marker or credentials; sessions never share a HOME; the worker env carries no host secrets.",
    limit: "Real directories and the real env builder on this host; the VM's own HOME is not exercised.",
  },
];

export interface TestCaseResult {
  name: string;
  outcome: "pass" | "fail" | "skipped";
}

export type GateVerdictValue = "PASS" | "WARN" | "BLOCK" | "not-recorded";

export interface GateVerdict {
  gate: string;
  verdict: GateVerdictValue;
  note?: string;
}

export interface EvidenceInput {
  commit: string;
  /** True when the working tree had uncommitted changes when the command ran. */
  dirty: boolean;
  command: string;
  testCases: TestCaseResult[];
  gates?: GateVerdict[];
  checks?: readonly PilotCheck[];
  /** Extra limitations beyond the per-check ones. */
  limitations?: string[];
}

export type CheckOutcome = "pass" | "fail" | "not-run";

export interface CheckEvidence extends PilotCheck {
  outcome: CheckOutcome;
  tests: Array<{ name: string; outcome: TestCaseResult["outcome"] }>;
}

export interface EvidenceBundle {
  commit: string;
  dirty: boolean;
  command: string;
  checks: CheckEvidence[];
  gates: GateVerdict[];
  limitations: string[];
}

const GATE_VALUES: ReadonlySet<string> = new Set(["PASS", "WARN", "BLOCK", "not-recorded"]);

function decodeXml(text: string): string {
  return text
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Reads test cases from bun's JUnit output. A case with a failure or error child failed; a skipped child skipped. */
export function parseJunit(xml: string): TestCaseResult[] {
  const results: TestCaseResult[] = [];
  const open = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  for (const match of xml.matchAll(open)) {
    const nameMatch = /\bname="([^"]*)"/.exec(match[1] ?? "");
    if (!nameMatch) continue;
    const body = match[3] ?? "";
    const outcome = /<(failure|error)\b/.test(body) ? "fail" : /<skipped\b/.test(body) ? "skipped" : "pass";
    results.push({ name: decodeXml(nameMatch[1]!), outcome });
  }
  return results;
}

export function buildEvidence(input: EvidenceInput): EvidenceBundle {
  const catalog = input.checks ?? PILOT_CHECKS;
  const checks = catalog.map((check): CheckEvidence => {
    const tag = `[${check.id}]`;
    const tests = input.testCases.filter((t) => t.name.includes(tag)).map((t) => ({ name: t.name, outcome: t.outcome }));
    const ran = tests.filter((t) => t.outcome !== "skipped");
    const outcome: CheckOutcome = ran.length === 0 ? "not-run" : ran.some((t) => t.outcome === "fail") ? "fail" : "pass";
    return { ...check, outcome, tests };
  });
  const gates = (input.gates ?? []).map((g) => {
    if (!GATE_VALUES.has(g.verdict)) throw new RangeError(`unknown gate verdict: ${String(g.verdict)}`);
    return g;
  });
  const limitations = [...(input.limitations ?? [])];
  if (input.dirty) limitations.push("The working tree was dirty when the command ran; the result may not match the commit.");
  if (gates.length === 0) limitations.push("No gate verdict was recorded in this bundle.");
  return { commit: input.commit, dirty: input.dirty, command: input.command, checks, gates, limitations };
}

export function renderEvidence(bundle: EvidenceBundle): string {
  const lines: string[] = [
    "# Worker-pool pilot evidence",
    "",
    `- Commit: \`${bundle.commit}\`${bundle.dirty ? " (dirty tree)" : ""}`,
    `- Command: \`${bundle.command}\``,
    "- Outcomes below come from that command's JUnit output, not from an agent's claim.",
    "",
    "## Checks",
    "",
    "| Id | Kind | Outcome | Claim |",
    "| --- | --- | --- | --- |",
    ...bundle.checks.map((c) => `| ${c.id} | ${c.kind} | ${c.outcome} | ${c.claim} |`),
    "",
    "## What each check does not show",
    "",
    ...bundle.checks.map((c) => `- ${c.id}: ${c.limit}`),
    "",
    "## Gate verdicts",
    "",
    ...(bundle.gates.length
      ? bundle.gates.map((g) => `- ${g.gate}: ${g.verdict}${g.note ? ` (${g.note})` : ""}`)
      : ["- none recorded"]),
    "",
    "## Limitations",
    "",
    ...(bundle.limitations.length ? bundle.limitations.map((l) => `- ${l}`) : ["- none beyond the per-check limits"]),
    "",
  ];
  return lines.join("\n");
}
