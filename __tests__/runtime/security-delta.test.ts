import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "../../.github/scripts/security-delta.py");
function compare(kind: string, base: unknown, head: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "security-delta-"));
  try {
    const paths = [join(dir, "base.json"), join(dir, "head.json")];
    [base, head].forEach((value, index) => writeFileSync(paths[index]!, JSON.stringify(value)));
    const result = Bun.spawnSync(["python3", script, kind, ...paths]);
    return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const audit = (...ids: string[]) => ({ results: [{ packages: [{ package: { ecosystem: "npm", name: "fixture", version: "1.0.0" }, vulnerabilities: ids.map(id => ({ id })) }] }] });
const sarif = (...hashes: string[]) => ({ version: "2.1.0", runs: [{ tool: { driver: { name: "CodeQL" } }, results: hashes.map(hash => ({ ruleId: "fixture/rule", locations: [{ physicalLocation: { artifactLocation: { uri: "src/test.ts" } } }], partialFingerprints: { primaryLocationLineHash: hash } })) }] });

test("audit distinguishes new advisory from inherited findings even at equal counts", () => {
  expect(compare("osv", audit("OLD"), audit("OLD")).code).toBe(0);
  const result = compare("osv", audit("OLD"), audit("NEW_SECRET_FIXTURE"));
  expect(result.code).toBe(1);
  expect(result.out).not.toContain("NEW_SECRET_FIXTURE");
  expect(result.err).toBe("");
});
test("CodeQL compares identity and multiplicity, not counts alone", () => {
  expect(compare("sarif", sarif("same"), sarif("same")).code).toBe(0);
  expect(compare("sarif", sarif("same"), sarif("same", "same")).code).toBe(1);
  expect(compare("sarif", sarif("same"), sarif("new")).code).toBe(1);
});
test("missing or malformed results fail closed", () => {
  expect(compare("osv", {}, audit()).code).toBe(2);
  expect(compare("sarif", sarif(), { runs: [] }).code).toBe(2);
});
