import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { PILOT_CHECKS, PILOT_TEST_FILE, buildEvidence, parseJunit, renderEvidence } from "../../src/pair/evidence";

const junit = `<?xml version="1.0"?>
<testsuites><testsuite name="f">
<testcase name="g &gt; [WP-1] first" classname="g" time="0.1"/>
<testcase name="g &gt; [WP-2] second" classname="g"><failure type="AssertionError"/></testcase>
<testcase name="g &gt; [WP-3] third" classname="g"><skipped/></testcase>
<testcase name="g &gt; [WP-4] fourth" classname="g"></testcase>
</testsuite></testsuites>`;

describe("pilot evidence bundle", () => {
  test("parseJunit reads pass, fail and skipped cases and decodes names", () => {
    expect(parseJunit(junit)).toEqual([
      { name: "g > [WP-1] first", outcome: "pass" },
      { name: "g > [WP-2] second", outcome: "fail" },
      { name: "g > [WP-3] third", outcome: "skipped" },
      { name: "g > [WP-4] fourth", outcome: "pass" },
    ]);
  });

  test("a check with no executed test is not-run, never pass", () => {
    const bundle = buildEvidence({ commit: "abc", dirty: false, command: "cmd", testCases: parseJunit(junit) });
    const byId = Object.fromEntries(bundle.checks.map((c) => [c.id, c.outcome]));
    expect(byId).toMatchObject({ "WP-1": "pass", "WP-2": "fail", "WP-3": "not-run", "WP-4": "pass", "WP-5": "not-run" });
  });

  test("gate verdicts are recorded as given and default to none; unknown verdicts are refused", () => {
    const none = buildEvidence({ commit: "abc", dirty: false, command: "cmd", testCases: [] });
    expect(none.gates).toEqual([]);
    expect(none.limitations.join(" ")).toContain("No gate verdict");
    const block = buildEvidence({ commit: "abc", dirty: false, command: "cmd", testCases: [], gates: [{ gate: "gate-code", verdict: "BLOCK", note: "n" }] });
    expect(renderEvidence(block)).toContain("- gate-code: BLOCK (n)");
    expect(() => buildEvidence({ commit: "abc", dirty: false, command: "cmd", testCases: [], gates: [{ gate: "g", verdict: "OK" as never }] })).toThrow();
  });

  test("a dirty tree is reported as a limitation and in the commit line", () => {
    const bundle = buildEvidence({ commit: "abc", dirty: true, command: "cmd", testCases: [] });
    expect(renderEvidence(bundle)).toContain("`abc` (dirty tree)");
    expect(bundle.limitations.join(" ")).toContain("dirty");
  });

  test("the rendered bundle names each check's kind and limit, and no coverage figure", () => {
    const text = renderEvidence(buildEvidence({ commit: "abc", dirty: false, command: "cmd", testCases: [] }));
    for (const check of PILOT_CHECKS) {
      expect(text).toContain(`| ${check.id} | ${check.kind} |`);
      expect(text).toContain(`- ${check.id}: ${check.limit}`);
    }
    expect(text.toLowerCase()).not.toContain("coverage %");
  });

  test("every catalogued check id has a tagged test in the pilot test file", () => {
    const source = readFileSync(PILOT_TEST_FILE, "utf8");
    for (const check of PILOT_CHECKS) expect(source).toContain(`[${check.id}]`);
  });
});
