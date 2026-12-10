import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildReport, cryptoBindings, digestEncoding, digestTruncation, importedCryptoApis, listFiles, loadCatalog,
  redactEvidence, reconcile, scanSource, scanTree, symbolSegments,
  type CatalogEntry,
} from "../../scripts/crypto-inventory";

/** A throwaway repository-shaped tree: the scan never touches the real one in these tests. */
function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "crypto-inventory-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

function entry(overrides: Partial<CatalogEntry> & Pick<CatalogEntry, "id" | "file" | "symbols" | "apis">): CatalogEntry {
  return {
    category: "non-security-hash",
    algorithm: "sha256",
    purpose: "fixture purpose",
    keySource: "none",
    lifetime: "n/a",
    trustBoundary: "local only",
    retention: "none",
    externalConstraints: "none",
    rotation: "none",
    owner: "anima",
    impact: "low",
    urgency: "P3",
    unknowns: [],
    ...overrides,
  };
}

const IMPORT_HASH = 'import { createHash } from "node:crypto";';

describe("crypto inventory binding", () => {
  test("only names the file binds from crypto count: a look-alike local function is not a use", () => {
    const text = [
      'import { createHash, randomBytes } from "node:crypto";',
      "function sign(value: string) { return value; }",
      'const digest = createHash("sha256").update("x").digest("hex");',
      "const nonce = randomBytes(16);",
      "function createHmac() { return 1; }",
    ].join("\n");
    expect([...importedCryptoApis(text)].sort()).toEqual(["createHash", "randomBytes"]);
    expect(scanSource("src/a.ts", text).map((site) => site.api).sort()).toEqual(["createHash", "randomBytes"]);
  });

  test("an alias is resolved to the API it binds, so the aliased call is the one that is found", () => {
    const text = [
      'import { createHash as hashOf, randomUUID as newId } from "node:crypto";',
      "export function a() {",
      '  return hashOf("sha256").update("x").digest("hex");',
      "}",
      "export function b() {",
      "  return newId();",
      "}",
    ].join("\n");
    const bindings = cryptoBindings(text);
    expect(bindings.find((b) => b.local === "hashOf")!.api).toBe("createHash");
    const sites = scanSource("src/a.ts", text);
    expect(sites.map((site) => `${site.api}@${site.symbol}`).sort()).toEqual(["createHash@a", "randomUUID@b"]);
    // The alias name itself is never reported as an API, and the real name is not counted when only the alias is used.
    expect(sites.some((site) => site.api === "hashOf")).toBe(false);
  });

  test("a namespace import is resolved through the namespace object", () => {
    const text = [
      'import * as nodeCrypto from "node:crypto";',
      "export const f = () => nodeCrypto.randomBytes(16);",
    ].join("\n");
    const sites = scanSource("src/a.ts", text);
    expect(sites.map((site) => `${site.api}@${site.symbol}`)).toEqual(["randomBytes@f"]);
    // A bare `randomBytes` without the namespace is not a use of the import.
    expect(scanSource("src/b.ts", 'import * as c from "node:crypto";\nrandomBytes(1);\n')).toEqual([]);
  });

  test("a name mentioned in a comment or a string is not a use", () => {
    const text = [
      IMPORT_HASH,
      "// createHash is mentioned here, and randomUUID too",
      'const sql = "select createHash, randomUUID from t";',
      "export const plain = 1;",
    ].join("\n");
    expect(scanSource("src/a.ts", text)).toEqual([]);
  });

  test("global WebCrypto calls are found without an import, with their enclosing symbol", () => {
    const text = "export const f = () => crypto.getRandomValues(new Uint8Array(32));";
    expect(scanSource("src/gateway.ts", text).map((site) => `${site.api}@${site.symbol}`)).toEqual(["getRandomValues@f"]);
    expect(scanSource("src/plain.ts", "export const a = 1;\n")).toEqual([]);
  });

  test("a name inside a regex literal is not a use, and a regex after a division still scans real code", () => {
    // rfcclub/anima#768: `const re = /createHash/;` names the API without calling it.
    const literals = [
      IMPORT_HASH,
      "export function f(flag: boolean) {",
      "  const re = /createHash/;",
      "  const gl = flag ? /randomBytes/.test(x) : /sign/gi;",
      "  return [re, gl];",
      "}",
    ].join("\n");
    expect(scanSource("src/a.ts", literals)).toEqual([]);
    // A real use on a line that also divides is still found: masking must not swallow the rest of the line.
    const mixed = [
      IMPORT_HASH,
      "export function g(total: number, n: number) {",
      "  const half = total / n; const h = createHash(\"sha256\");",
      "  return [half, h];",
      "}",
    ].join("\n");
    expect(scanSource("src/a.ts", mixed).map((site) => site.api)).toEqual(["createHash"]);
  });

  test("a default import, a namespace require and a destructured require are all resolved", () => {
    // rfcclub/anima#768: `import crypto from "node:crypto"` and `require(..)` must not hide new usage.
    const def = [
      'import crypto from "node:crypto";',
      "export function f() {",
      '  return crypto.createHash("sha256").update("x").digest("hex");',
      "}",
    ].join("\n");
    expect(scanSource("src/a.ts", def).map((site) => `${site.api}@${site.symbol}`)).toEqual(["createHash@f"]);

    const nsRequire = [
      'const nodeCrypto = require("node:crypto");',
      "export function f() {",
      "  return nodeCrypto.randomBytes(16);",
      "}",
    ].join("\n");
    expect(scanSource("src/b.ts", nsRequire).map((site) => `${site.api}@${site.symbol}`)).toEqual(["randomBytes@f"]);

    const destructured = [
      'const { createHash, createHmac: mac } = require("node:crypto");',
      "export function f() {",
      '  return [createHash("sha256"), mac("sha256", "k")];',
      "}",
    ].join("\n");
    expect(scanSource("src/c.ts", destructured).map((site) => site.api).sort()).toEqual(["createHash", "createHmac"]);

    // A default import may share the statement with a named one.
    const mixed = [
      'import crypto, { createHash as hashOf } from "node:crypto";',
      "export function f() {",
      "  return [crypto.randomBytes(8), hashOf(\"sha256\")];",
      "}",
    ].join("\n");
    expect(scanSource("src/e.ts", mixed).map((site) => site.api).sort()).toEqual(["createHash", "randomBytes"]);

    // A default import of something else, or a local `crypto` variable, is not the module.
    expect(scanSource("src/d.ts", 'import crypto from "./local.js";\nexport const f = () => crypto.createHash("x");\n')).toEqual([]);
  });
});

describe("crypto inventory scanner blind spots", () => {
  test("a use on the same line as its import is still counted", () => {
    // rfcclub/anima#768: skipping the whole import line hid a use written beside the import.
    const sameLine = 'import { createHash } from "node:crypto"; createHash("sha256");';
    expect(scanSource("src/a.ts", sameLine).map((site) => site.api)).toEqual(["createHash"]);
    // The import statement itself is still not a use, so a plain import line stays quiet.
    expect(scanSource("src/b.ts", 'import { createHash } from "node:crypto";\n')).toEqual([]);
    // `require` forms behave the same way.
    const requireLine = 'const { randomBytes } = require("node:crypto"); randomBytes(16);';
    expect(scanSource("src/c.ts", requireLine).map((site) => site.api)).toEqual(["randomBytes"]);
  });

  test("a brace inside a template interpolation does not end it, so later code is still scanned", () => {
    // rfcclub/anima#768: an object literal inside `${...}` used to close the interpolation at its own `}`.
    const text = [
      IMPORT_HASH,
      'export const f = (x: number) => `a ${JSON.stringify({ x })} b`;',
      'export const h = () => createHash("sha256");',
    ].join("\n");
    expect(scanSource("src/a.ts", text).map((site) => `${site.api}@${site.symbol}`)).toEqual(["createHash@h"]);
    // A use inside the interpolation is still found after a nested brace.
    const nested = [
      'import { randomUUID } from "node:crypto";',
      "export const g = () => `${ { a: 1 } }`;",
      "export const k = () => `${ ({ a: randomUUID() }).a }`;",
    ].join("\n");
    expect(scanSource("src/b.ts", nested).map((site) => site.api)).toEqual(["randomUUID"]);
  });

  test("a comment between the digest call and its slice does not hide the truncation", () => {
    expect(digestTruncation('x.digest("hex") /* 12 chars */ .slice(0, 12)', 1))
      .toEqual({ length: 12, encoding: "hex", bits: 48 });
    expect(digestTruncation('x.digest("hex") // 12 chars\n  .slice(0, 12)', 1))
      .toEqual({ length: 12, encoding: "hex", bits: 48 });
    const scanned = scanSource("src/a.ts", [
      IMPORT_HASH,
      "export function h() {",
      '  return createHash("sha256").update("x").digest("hex") /* keep 12 */ .slice(0, 12);',
      "}",
    ].join("\n"));
    expect(scanned[0]!.truncation).toEqual({ length: 12, encoding: "hex", bits: 48 });
  });

  test("a `.slice(0, n)` in a string or template body is not read as the digest's truncation", () => {
    // The masking already blanks these, but digestTruncation works on raw text: it must ignore literal bodies.
    expect(digestTruncation('x.digest("hex") + ".slice(0, 12)"', 1)).toBeUndefined();
    expect(digestTruncation('x.digest("hex") + `.slice(0, 12)`', 1)).toBeUndefined();
    expect(digestTruncation("x.digest(\"hex\") /* .slice(0, 12) */", 1)).toBeUndefined();
    // Template text right after an interpolation is the common shape: the `.slice` is not the digest's.
    expect(digestTruncation('const s = `${x.digest("hex")}.slice(0, 12)`', 12)).toBeUndefined();
    // A digest-shaped fragment that is entirely inside a literal is not a digest at all, so it cannot truncate.
    expect(digestTruncation('"x.digest(\\"hex\\").slice(0, 12)"', 1)).toBeUndefined();
    expect(digestTruncation('`x.digest("hex").slice(0, 12)`', 1)).toBeUndefined();
    const scanned = scanSource("src/a.ts", [
      IMPORT_HASH,
      "export function h() {",
      '  return [createHash("sha256").update("x").digest("hex"), ".slice(0, 12)"];',
      "}",
    ].join("\n"));
    expect(scanned[0]!.truncation).toBeUndefined();
  });

  test("a `/` after a colon divides, so a later `/` on the line does not mask real code", () => {
    // rfcclub/anima#768: `:` was missing from the value set, so `/` was taken as a regex start and the code
    // between it and a later `/` was masked — hiding a crypto use.
    const text = [
      IMPORT_HASH,
      "export const o = { ratio: 1 / 2, label: \"x\" };",
      'export const h = () => createHash("sha256");',
    ].join("\n");
    expect(scanSource("src/a.ts", text).map((site) => site.api)).toEqual(["createHash"]);
    const label = [
      IMPORT_HASH,
      "export function f(flag: boolean) {",
      "  const x = flag ? 4 / 2 : 8 / 2;",
      '  return [x, createHash("sha256")];',
      "}",
    ].join("\n");
    expect(scanSource("src/b.ts", label).map((site) => site.api)).toEqual(["createHash"]);
  });
});

describe("crypto inventory identity", () => {
  test("two uses of one API in different functions are two sites, one per symbol", () => {
    const text = [
      IMPORT_HASH,
      "export function a() {",
      '  return createHash("sha256").update("x").digest("hex");',
      "}",
      "export function b() {",
      '  return createHash("sha256").update("y").digest("hex");',
      "}",
    ].join("\n");
    expect(scanSource("src/a.ts", text).map((site) => site.symbol).sort()).toEqual(["a", "b"]);
  });

  test("a new API in a file already scanned is a separate site even in the same function", () => {
    const text = [
      'import { createHash, sign, createPrivateKey } from "node:crypto";',
      "export function f(key: string) {",
      '  const h = createHash("sha256").update(key).digest("hex");',
      "  return [createPrivateKey(key), sign(null, Buffer.from(h), createPrivateKey(key))];",
      "}",
    ].join("\n");
    const sites = scanSource("src/a.ts", text);
    expect(sites.map((site) => site.api).sort()).toEqual(["createHash", "createPrivateKey", "sign"]);
    expect(sites.every((site) => site.symbol === "f")).toBe(true);
  });

  test("a class method and a field are labelled by their scope, and nested blocks add no label", () => {
    const text = [
      'import { randomUUID } from "node:crypto";',
      "export class A {",
      "  private id = randomUUID();",
      "  m() {",
      "    if (true) { return randomUUID(); }",
      "    return 1;",
      "  }",
      "}",
    ].join("\n");
    expect(scanSource("src/a.ts", text).map((site) => `${site.api}@${site.symbol}`).sort()).toEqual(["randomUUID@A", "randomUUID@A.m"]);
  });

  test("a multi-line signature labels the body, not the parameter list", () => {
    const text = [
      'import { sign } from "node:crypto";',
      "export function g(input: {",
      "  a: string;",
      "}): string {",
      '  return sign(null, Buffer.from(input.a), input.a as never);',
      "}",
    ].join("\n");
    const symbols = symbolSegments(text.split("\n")).map((segments) => segments[0]!.label);
    expect(symbols[3]).toBe("g");
    expect(scanSource("src/a.ts", text).map((site) => site.symbol)).toEqual(["g"]);
  });
});

describe("crypto inventory digest measurement", () => {
  test("the truncation is measured from the digest's own statement, in its real encoding", () => {
    const hex = scanSource("src/a.ts", [
      IMPORT_HASH,
      "export function a() {",
      '  return createHash("sha256").update("x").digest("hex").slice(0, 12);',
      "}",
    ].join("\n"));
    expect(hex[0]!.truncation).toEqual({ length: 12, encoding: "hex", bits: 48 });

    const b64 = scanSource("src/b.ts", [
      IMPORT_HASH,
      "export function b() {",
      '  return createHash("sha256").update("x").digest("base64").slice(0, 10);',
      "}",
    ].join("\n"));
    expect(b64[0]!.truncation).toEqual({ length: 10, encoding: "base64", bits: 60 });
  });

  test("the 64-bit boundary is the declared rule, and a nearby unrelated slice is not a truncation", () => {
    const under = scanSource("src/a.ts", [
      IMPORT_HASH,
      "export const a = () => createHash(\"sha256\").update(\"x\").digest(\"hex\").slice(0, 15);",
    ].join("\n"));
    expect(under[0]!.truncation!.bits).toBe(60);
    const atBoundary = scanSource("src/b.ts", [
      IMPORT_HASH,
      "export const b = () => createHash(\"sha256\").update(\"x\").digest(\"hex\").slice(0, 16);",
    ].join("\n"));
    expect(atBoundary[0]!.truncation).toBeUndefined();
    // A `slice` on a non-digest value in the same function is not the digest's prefix.
    const unrelated = scanSource("src/c.ts", [
      IMPORT_HASH,
      "export function c(s: string) {",
      "  const head = s.slice(0, 15);",
      '  return createHash("sha256").update(head).digest("hex");',
      "}",
    ].join("\n"));
    expect(unrelated[0]!.truncation).toBeUndefined();
  });

  test("a truncation chained across lines is still measured, and a blank line does not hide it", () => {
    // rfcclub/anima#768: the chain may break before `.slice`, and the statement may span more lines than a window.
    const newlineBeforeSlice = scanSource("src/a.ts", [
      IMPORT_HASH,
      "export function h() {",
      '  return createHash("sha256").update("x").digest("hex")',
      "    .slice(0, 12);",
      "}",
    ].join("\n"));
    expect(newlineBeforeSlice[0]!.truncation).toEqual({ length: 12, encoding: "hex", bits: 48 });

    const blankLine = scanSource("src/b.ts", [
      IMPORT_HASH,
      "export function h() {",
      '  return createHash("sha256").update("x").digest("hex")',
      "",
      "    .slice(0, 12);",
      "}",
    ].join("\n"));
    expect(blankLine[0]!.truncation).toEqual({ length: 12, encoding: "hex", bits: 48 });

    // A long chain must not fall outside the scanned window and silently look untruncated.
    const longChain = scanSource("src/c.ts", [
      IMPORT_HASH,
      "export function h() {",
      '  return createHash("sha256")',
      ...Array.from({ length: 9 }, (_, i) => `    .update("${i}")`),
      '    .digest("hex")',
      "    .slice(0, 12);",
      "}",
    ].join("\n"));
    expect(longChain[0]!.truncation).toEqual({ length: 12, encoding: "hex", bits: 48 });

    expect(digestTruncation('x.digest("hex")\n\n  .slice(0, 12)', 1)).toEqual({ length: 12, encoding: "hex", bits: 48 });

    // A bracket or `;` inside a string argument cannot end the statement before the `.slice` is read.
    const stringBrackets = scanSource("src/d.ts", [
      IMPORT_HASH,
      "export function h() {",
      '  return createHash("sha256").update("} ; )").digest("hex")',
      "    .slice(0, 12);",
      "}",
    ].join("\n"));
    expect(stringBrackets[0]!.truncation).toEqual({ length: 12, encoding: "hex", bits: 48 });
  });

  test("the encoding of a three-argument digest call is read from the arguments, not assumed", () => {
    expect(digestEncoding('x.digest("base64url")', 1)).toBe("base64url");
    expect(digestEncoding("x.digest()", 1)).toBe("raw");
    expect(digestTruncation('x.digest("hex").slice(0, 12)', 1)).toEqual({ length: 12, encoding: "hex", bits: 48 });
  });
});

describe("crypto inventory walk", () => {
  test("tests, fixtures, dependencies and build output are not scanned", () => {
    const root = tree({
      "src/a.ts": `${IMPORT_HASH}\ncreateHash("sha256");\n`,
      "src/a.test.ts": `${IMPORT_HASH}\ncreateHash("sha256");\n`,
      "src/__tests__/b.ts": `${IMPORT_HASH}\ncreateHash("sha256");\n`,
      "src/mesh/fixtures/c.ts": `${IMPORT_HASH}\ncreateHash("sha256");\n`,
      "node_modules/dep/d.ts": `${IMPORT_HASH}\ncreateHash("sha256");\n`,
      ".anima/dist/e.js": `${IMPORT_HASH}\ncreateHash("sha256");\n`,
      "README.md": "not source\n",
    });
    expect(listFiles(root)).toEqual(["src/a.ts"]);
    expect(scanTree(root).map((site) => site.file)).toEqual(["src/a.ts"]);
  });

  test("a symlinked file or directory is not followed", () => {
    const root = tree({ "src/a.ts": `${IMPORT_HASH}\ncreateHash("sha256");\n`, "outside/b.ts": `${IMPORT_HASH}\ncreateHash("sha256");\n` });
    symlinkSync(join(root, "outside", "b.ts"), join(root, "src", "linked.ts"));
    symlinkSync(join(root, "outside"), join(root, "src", "linked-dir"));
    expect(listFiles(root)).toEqual(["src/a.ts"]);
  });
});

describe("crypto inventory reconciliation", () => {
  const site = { file: "src/a.ts", api: "createHash", symbol: "f", lines: [3], symbolLine: 2 };

  test("a use without an entry for its symbol is an error naming the file and line", () => {
    const findings = reconcile([site], [], ".");
    expect(findings).toHaveLength(1);
    expect(findings[0]!.rule).toBe("unclassified");
    expect(findings[0]!.level).toBe("error");
    expect(findings[0]!.where).toBe(join(".", "src/a.ts") + ":3");
    expect(findings[0]!.detail).toContain("f");
  });

  test("an entry for another symbol of the same file does not classify this use", () => {
    const findings = reconcile([site], [entry({ id: "a", file: "src/a.ts", symbols: ["other"], apis: ["createHash"] })], ".");
    // The use is unclassified, and the entry that names a different symbol is stale: both are reported.
    expect(findings.map((f) => f.rule)).toEqual(["unclassified", "stale-entry"]);
  });

  test("a matching entry classifies the use; an entry for a removed use is a stale warning", () => {
    expect(reconcile([site], [entry({ id: "a", file: "src/a.ts", symbols: ["f"], apis: ["createHash"] })], ".")).toEqual([]);
    const stale = reconcile([], [entry({ id: "b", file: "src/a.ts", symbols: ["f"], apis: ["createHmac"] })], ".");
    expect(stale.map((f) => f.rule)).toEqual(["stale-entry"]);
    expect(stale[0]!.level).toBe("warn");
  });

  test("a truncated digest without a declared role is an error", () => {
    const truncation = { length: 12, encoding: "hex" as const, bits: 48 };
    const undeclared = reconcile([{ ...site, truncation }], [entry({ id: "a", file: "src/a.ts", symbols: ["f"], apis: ["createHash"] })], ".");
    expect(undeclared.map((f) => f.rule)).toEqual(["undeclared-truncation"]);
    const declared = reconcile(
      [{ ...site, truncation }],
      [entry({ id: "a", file: "src/a.ts", symbols: ["f"], apis: ["createHash"], truncatedDigest: "change-detector" })],
      ".",
    );
    expect(declared).toEqual([]);
  });

  test("a truncated digest declared as an approval binding stays a visible warning with its measured width", () => {
    // rfcclub/anima#768: issueDigest12 gates a work against a changed issue. It is declared, not silently accepted.
    const findings = reconcile(
      [{ ...site, truncation: { length: 12, encoding: "hex", bits: 48 } }],
      [entry({ id: "approval", file: "src/a.ts", symbols: ["f"], apis: ["createHash"], truncatedDigest: "approval-binding", impact: "high", urgency: "P1" })],
      ".",
    );
    expect(findings.map((f) => f.rule)).toEqual(["truncated-digest-as-authorization"]);
    expect(findings[0]!.level).toBe("warn");
    // The evidence names the measured width (12 hex characters = 48 bits), not an inferred one.
    expect(findings[0]!.detail).toContain("48 bits");
  });
});

describe("crypto inventory catalog", () => {
  const base = {
    file: "src/a.ts", symbols: ["f"], category: "non-security-hash", algorithm: "sha256", purpose: "p",
    keySource: "none", lifetime: "n/a", trustBoundary: "local", retention: "none", externalConstraints: "none",
    rotation: "none", owner: "anima", impact: "low", urgency: "P3", unknowns: [],
  };
  const root = tree({
    "docs/security/crypto-inventory.json": JSON.stringify({ entries: [
      { ...base, id: "ok", apis: ["createHash"] },
      { ...base, id: "bad", apis: ["createHmac"], truncatedDigest: "authorization" },
      { ...base, id: "nosymbol", symbols: [], apis: ["randomUUID"] },
    ] }),
  });

  test("a bad enumerated field or a missing symbol is a finding, never a silent skip", () => {
    const { entries, findings } = loadCatalog(join(root, "docs/security/crypto-inventory.json"));
    expect(entries.map((e) => e.id)).toEqual(["ok"]);
    expect(findings.map((f) => f.rule)).toEqual(["invalid-entry", "invalid-entry"]);
    expect(findings[0]!.detail).toContain("truncatedDigest");
    expect(findings[1]!.detail).toContain("symbols");
  });

  test("a missing catalog is reported, not read as covered", () => {
    const report = buildReport(root, join(root, "docs/security/nope.json"), ["src"]);
    expect(report.findings.some((f) => f.rule === "unreadable")).toBe(true);
  });
});

/** Assembled from parts so no key or token shape is committed as a literal (the publish guard refuses those). */
const PEM_BEGIN = ["-----BEGIN", "PRIVATE", "KEY-----"].join(" ");
const GH_TOKEN = "ghp_" + "a".repeat(36);

describe("crypto inventory redaction", () => {
  test("evidence never carries a key, a token or a stored digest", () => {
    const findings = reconcile([{ file: "src/a.ts", api: "createSign", symbol: "f", lines: [1], symbolLine: 1 }], [], ".")
      .map((f) => ({ ...f, detail: `${f.detail} key=${PEM_BEGIN}MIIEvQIBADANBgkqhkiG9w0BAQEFAASC token=${GH_TOKEN} digest=${"b".repeat(64)}` }));
    const output = JSON.stringify(findings.map((f) => redactEvidence(f.detail)));
    expect(output).not.toContain(PEM_BEGIN);
    expect(output).not.toContain("ghp_");
    expect(output).not.toContain("b".repeat(64));
    expect(redactEvidence("src/a.ts:12")).toBe("src/a.ts:12");
  });

  test("the scan itself never reads a value out of a crypto call", () => {
    const text = 'import { createHmac } from "node:crypto";\nconst mac = createHmac("sha256", process.env.SECRET).update(x).digest("hex");\n';
    const [site] = scanSource("src/a.ts", text);
    expect(Object.keys(site!).sort()).toEqual(["api", "file", "lines", "symbol", "symbolLine"]);
  });
});

describe("crypto inventory of this repository", () => {
  // rfcclub/anima#768: the inventory is only worth having if it is checked against the tree, not just the fixtures.
  const root = join(import.meta.dir, "..", "..");

  test("every crypto use in the tree is classified, and no truncation is undeclared", () => {
    const report = buildReport(root);
    const errors = report.findings.filter((finding) => finding.level === "error");
    expect(errors.map((finding) => `${finding.rule} ${finding.where}`)).toEqual([]);
    expect(report.counts.classified).toBe(report.counts.sites);
  });

  test("the approval digest stays a visible warning with its measured width", () => {
    const report = buildReport(root);
    const approval = report.findings.filter((finding) => finding.rule === "truncated-digest-as-authorization");
    expect(approval.length).toBeGreaterThan(0);
    for (const finding of approval) {
      expect(finding.level).toBe("warn");
      expect(finding.detail).toMatch(/48 bits/);
    }
    expect(approval.some((finding) => finding.where.endsWith(join("src", "work", "approval.ts")))).toBe(true);
  });

  test("a credential is never classified as a correlation id", () => {
    // rfcclub/anima#768: a value that admits a caller is a bearer credential. The identity-runtime transport mints
    // a capability token, so an entry for it must be random-credential, not random-correlation.
    const report = buildReport(root);
    // A correlation entry's *purpose* may not name a credential while its trust boundary says it admits a caller.
    // The boilerplate "an identifier, never an authorization" states the negation, so it is not counted as admitting.
    const credentialWords = /\b(bearer|capability|token|credential|secret|session id|csrf)\b/i;
    for (const entry of report.entries) {
      if (entry.category !== "random-correlation") continue;
      const admits = /\b(authoriz\w*|admits?|admitting|authenticat\w*)\b/i.test(entry.trustBoundary)
        && !/never\s+(?:an?\s+)?authoriz/i.test(entry.trustBoundary);
      expect({ id: entry.id, credentialish: credentialWords.test(entry.purpose) && admits })
        .toEqual({ id: entry.id, credentialish: false });
    }
    const transport = report.entries.filter((entry) =>
      entry.file === "packages/identity-runtime/src/transport.ts" && entry.apis.includes("randomUUID"));
    expect(transport.map((entry) => entry.category)).toEqual(["random-credential"]);
  });

  test("the catalog classifies individual symbols, so a new use in a new function is not silently covered", () => {
    const report = buildReport(root);
    const multi = report.sites.filter((site) => site.file === join("src", "work", "arg-repairs.ts"));
    expect(new Set(multi.map((site) => site.symbol)).size).toBeGreaterThan(1);
  });
});
