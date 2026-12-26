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

function exceptionRun(mode: "audit" | "delta", entries: unknown, base: unknown, head: unknown, today = "2026-01-10", raw?: string) {
  const dir = mkdtempSync(join(tmpdir(), "security-exceptions-"));
  try {
    const file = join(dir, "exceptions.json"), b = join(dir, "base.json"), h = join(dir, "head.json");
    writeFileSync(file, raw ?? JSON.stringify({ exceptions: entries }));
    writeFileSync(b, JSON.stringify(base)); writeFileSync(h, JSON.stringify(head));
    const args = mode === "audit" ? ["osv-audit", file, h] : ["osv", b, h, file];
    const result = Bun.spawnSync(["python3", script, ...args], { env: { ...process.env, SECURITY_EXCEPTIONS_TODAY: today } });
    return { code: result.exitCode, out: result.stdout.toString() };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const entry = (advisory: string, over: Record<string, string> = {}) => ({ advisory, package: "fixture", version: "1.0.0", reason: "no fix", expires: "2026-01-10", ...over });
const A = "GHSA-aaaa-bbbb-cccc", B = "GHSA-dddd-eeee-ffff";

test("exceptions: listed passes, unlisted fails even beside a listed one", () => {
  expect(exceptionRun("audit", [entry(A)], audit(), audit(A)).code).toBe(0);
  const r = exceptionRun("audit", [entry(A)], audit(), audit(A, B));
  expect(r.code).toBe(1);
  expect(r.out).toContain("1 excepted, 1 remaining");
  expect(r.out).not.toContain(B);
});
test("exceptions: other version does not match", () => {
  expect(exceptionRun("audit", [entry(A, { version: "2.0.0" })], audit(), audit(A)).code).toBe(1);
});
test("exceptions: applies through its UTC date, not after", () => {
  expect(exceptionRun("audit", [entry(A)], audit(), audit(A), "2026-01-10").code).toBe(0);
  expect(exceptionRun("audit", [entry(A)], audit(), audit(A), "2026-01-11").code).toBe(1);
});
test("exceptions: stale entry is reported and does not fail", () => {
  const r = exceptionRun("audit", [entry(B)], audit(), audit());
  expect(r.code).toBe(0);
  expect(r.out).toContain("1 stale");
});
test("exceptions: malformed file fails", () => {
  expect(exceptionRun("audit", [], audit(), audit(), "2026-01-10", "{nope").code).toBe(2);
  expect(exceptionRun("audit", [{ ...entry(A), reason: undefined }], audit(), audit()).code).toBe(2);
  expect(exceptionRun("audit", [entry(A, { expires: "10-01-2026" })], audit(), audit()).code).toBe(2);
  expect(exceptionRun("audit", [entry("NOT-AN-ID")], audit(), audit()).code).toBe(2);
});
test("exceptions: delta passes a listed new finding and fails an unlisted one", () => {
  expect(exceptionRun("delta", [entry(A)], audit(), audit(A)).code).toBe(0);
  expect(exceptionRun("delta", [entry(A)], audit(), audit(A, B)).code).toBe(1);
});
