import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildReport, importedCryptoApis, listFiles, loadCatalog, redactEvidence, reconcile, scanSource, scanTree,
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

function entry(overrides: Partial<CatalogEntry> & Pick<CatalogEntry, "id" | "file" | "apis">): CatalogEntry {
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

describe("crypto inventory scan", () => {
  test("only names imported from crypto count: a look-alike local function is not a call site", () => {
    const text = [
      'import { createHash, randomBytes } from "node:crypto";',
      "function sign(value: string) { return value; }",
      'const digest = createHash("sha256").update("x").digest("hex");',
      "const nonce = randomBytes(16);",
      'const other = import { createHmac }',
    ].join("\n");
    const apis = importedCryptoApis(text);
    expect([...apis].sort()).toEqual(["createHash", "randomBytes"]);
    const sites = scanSource("src/a.ts", text);
    expect(sites.map((site) => site.api).sort()).toEqual(["createHash", "randomBytes"]);
    expect(sites.find((site) => site.api === "createHash")!.lines).toEqual([3]);
  });

  test("an aliased and a dynamic crypto import are both recognised", () => {
    const text = [
      'import { createHash as hashOf, timingSafeEqual } from "node:crypto";',
      'const { randomBytes } = await import("node:crypto");',
      'import * as crypto from "node:crypto";',
    ].join("\n");
    const apis = importedCryptoApis(text);
    expect(apis.has("createHash")).toBe(true);
    expect(apis.has("timingSafeEqual")).toBe(true);
    expect(apis.has("randomBytes")).toBe(true);
    expect(apis.has("getRandomValues")).toBe(true);
  });

  test("namespaced WebCrypto calls are found without an import, and unrelated files yield nothing", () => {
    const namespaced = scanSource("src/gateway.ts", "const token = crypto.getRandomValues(new Uint8Array(32));");
    expect(namespaced.map((site) => site.api)).toEqual(["getRandomValues"]);
    expect(scanSource("src/plain.ts", "export const a = 1;\n")).toEqual([]);
  });

  test("a digest truncated below 64 bits is recorded, a full digest is not", () => {
    const truncated = scanSource("src/a.ts", [
      'import { createHash } from "node:crypto";',
      'const d = createHash("sha256").update(body).digest("hex").slice(0, 12);',
    ].join("\n"));
    expect(truncated[0]!.truncation).toBe(12);
    const full = scanSource("src/b.ts", [
      'import { createHash } from "node:crypto";',
      'const d = createHash("sha256").update(body).digest("hex");',
    ].join("\n"));
    expect(full[0]!.truncation).toBeUndefined();
  });

  test("tests, fixtures, dependencies and build output are not scanned", () => {
    const root = tree({
      "src/a.ts": 'import { createHash } from "node:crypto";\ncreateHash("sha256");\n',
      "src/a.test.ts": 'import { createHash } from "node:crypto";\ncreateHash("sha256");\n',
      "src/__tests__/b.ts": 'import { createHash } from "node:crypto";\ncreateHash("sha256");\n',
      "src/mesh/fixtures/c.ts": 'import { createHash } from "node:crypto";\ncreateHash("sha256");\n',
      "node_modules/dep/d.ts": 'import { createHash } from "node:crypto";\ncreateHash("sha256");\n',
      ".anima/dist/e.js": 'import { createHash } from "node:crypto";\ncreateHash("sha256");\n',
      "README.md": "not source\n",
    });
    expect(listFiles(root)).toEqual(["src/a.ts"]);
    expect(scanTree(root).map((site) => site.file)).toEqual(["src/a.ts"]);
  });
});

describe("crypto inventory reconciliation", () => {
  const site = { file: "src/a.ts", api: "createHash", lines: [3] };

  test("a call site without an entry is an error naming the file and line", () => {
    const findings = reconcile([site], [], ".");
    expect(findings).toHaveLength(1);
    expect(findings[0]!.rule).toBe("unclassified");
    expect(findings[0]!.level).toBe("error");
    expect(findings[0]!.where).toBe(join(".", "src/a.ts") + ":3");
  });

  test("a matching entry classifies the site; an entry for a removed call site is a stale warning", () => {
    expect(reconcile([site], [entry({ id: "a", file: "src/a.ts", apis: ["createHash"] })], ".")).toEqual([]);
    const stale = reconcile([], [entry({ id: "b", file: "src/a.ts", apis: ["createHmac"] })], ".");
    expect(stale.map((f) => f.rule)).toEqual(["stale-entry"]);
    expect(stale[0]!.level).toBe("warn");
  });

  test("a truncated digest without a declared role is an error", () => {
    const undeclared = reconcile([{ ...site, truncation: 12 }], [entry({ id: "a", file: "src/a.ts", apis: ["createHash"] })], ".");
    expect(undeclared.map((f) => f.rule)).toEqual(["undeclared-truncation"]);
    const declared = reconcile(
      [{ ...site, truncation: 12 }],
      [entry({ id: "a", file: "src/a.ts", apis: ["createHash"], truncatedDigest: "change-detector" })],
      ".",
    );
    expect(declared).toEqual([]);
  });

  test("a truncated digest declared as an approval binding stays visible as a warning", () => {
    // rfcclub/anima#768: issueDigest12 gates a work against a changed issue. It is declared, not silently accepted.
    const findings = reconcile(
      [{ ...site, truncation: 12 }],
      [entry({ id: "approval", file: "src/a.ts", apis: ["createHash"], truncatedDigest: "approval-binding", impact: "high", urgency: "P1" })],
      ".",
    );
    expect(findings.map((f) => f.rule)).toEqual(["truncated-digest-as-authorization"]);
    expect(findings[0]!.level).toBe("warn");
    expect(findings[0]!.detail).toContain("approval");
    // The evidence names the real width of the shortened digest (12 hex characters = 48 bits), not a guess.
    expect(findings[0]!.detail).toContain("48 bits");
  });
});

describe("crypto inventory catalog", () => {
  const root = tree({
    "docs/security/crypto-inventory.json": JSON.stringify({ entries: [
      { id: "ok", file: "src/a.ts", apis: ["createHash"], category: "non-security-hash", algorithm: "sha256", purpose: "p",
        keySource: "none", lifetime: "n/a", trustBoundary: "local", retention: "none", externalConstraints: "none",
        rotation: "none", owner: "anima", impact: "low", urgency: "P3", unknowns: [] },
      { id: "bad", file: "src/b.ts", apis: ["createHmac"], category: "symmetric-mac", algorithm: "hmac-sha256", purpose: "p",
        keySource: "env", lifetime: "n/a", trustBoundary: "local", retention: "none", externalConstraints: "none",
        rotation: "none", owner: "anima", impact: "high", urgency: "P1", unknowns: [], truncatedDigest: "authorization" },
    ] }),
  });

  test("a bad enumerated field is a finding, never a silent skip", () => {
    const { entries, findings } = loadCatalog(join(root, "docs/security/crypto-inventory.json"));
    expect(entries.map((e) => e.id)).toEqual(["ok"]);
    expect(findings.map((f) => f.rule)).toEqual(["invalid-entry"]);
    expect(findings[0]!.detail).toContain("truncatedDigest");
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
    const findings = reconcile([
      { file: "src/a.ts", api: "createSign", lines: [1] },
    ], [], ".").map((f) => ({ ...f, detail: `${f.detail} key=${PEM_BEGIN}MIIEvQIBADANBgkqhkiG9w0BAQEFAASC token=${GH_TOKEN} digest=${"b".repeat(64)}` }));
    const output = JSON.stringify(findings.map((f) => redactEvidence(f.detail)));
    expect(output).not.toContain(PEM_BEGIN);
    expect(output).not.toContain("ghp_");
    expect(output).not.toContain("b".repeat(64));
    expect(redactEvidence("src/a.ts:12")).toBe("src/a.ts:12");
  });

  test("the scan itself never reads a value out of a crypto call", () => {
    const text = 'import { createHmac } from "node:crypto";\nconst mac = createHmac("sha256", process.env.SECRET).update(x).digest("hex");\n';
    const [site] = scanSource("src/a.ts", text);
    expect(Object.keys(site!).sort()).toEqual(["api", "file", "lines"]);
  });
});

describe("crypto inventory of this repository", () => {
  // rfcclub/anima#768: the inventory is only worth having if it is checked against the tree, not just the fixtures.
  const root = join(import.meta.dir, "..", "..");

  test("every crypto call site in the tree is classified, and no truncation is undeclared", () => {
    const report = buildReport(root);
    const errors = report.findings.filter((finding) => finding.level === "error");
    expect(errors.map((finding) => `${finding.rule} ${finding.where}`)).toEqual([]);
    expect(report.counts.classified).toBe(report.counts.sites);
  });

  test("a truncated digest used as an approval binding stays a visible warning with its real width", () => {
    const report = buildReport(root);
    const approval = report.findings.filter((finding) => finding.rule === "truncated-digest-as-authorization");
    expect(approval.length).toBeGreaterThan(0);
    for (const finding of approval) {
      expect(finding.level).toBe("warn");
      expect(finding.detail).toMatch(/\d+ bits/);
    }
    expect(approval.some((finding) => finding.where.endsWith(join("src", "work", "approval.ts")))).toBe(true);
  });
});
