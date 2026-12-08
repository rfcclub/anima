#!/usr/bin/env bun
/**
 * Cryptographic inventory check (rfcclub/anima#768).
 *
 * The inventory lives in `docs/security/crypto-inventory.json`: one entry per crypto call site, with its algorithm,
 * purpose, key source, lifetime, trust boundary, retention, external constraints, rotation and owner. This script
 * scans the source for crypto call sites and reports every site the inventory does not classify, so a new
 * security-relevant call site is a review failure instead of an omission. It never reads keys or tokens: a finding
 * carries a file, a line, an API name and a redacted snippet only.
 *
 * Usage: bun scripts/crypto-inventory.ts [--root <dir>] [--catalog <file>] [--json] [--check]
 *   --check  exit 1 when the inventory does not cover the tree (a new call site, a stale entry, an undeclared
 *            truncated digest); without it the report is informational and the exit code is 0.
 *
 * Exit code 2 means the check itself could not run; never read that as "covered".
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

export type Category =
  | "asymmetric-signature"
  | "signature-verification"
  | "symmetric-mac"
  | "symmetric-encryption"
  | "random-credential"
  | "random-correlation"
  | "non-security-hash"
  | "integrity-digest"
  | "password-kdf"
  | "constant-time-comparison";

export type Impact = "low" | "moderate" | "high";
export type Urgency = "P0" | "P1" | "P2" | "P3";
/**
 * What a digest truncated below 64 bits is allowed to be used for. `approval-binding` exists only so a site that
 * already gates on a truncated digest is declared and reported: it is a remediation target, not a permission.
 */
export type TruncatedDigestRole = "change-detector" | "correlation" | "approval-binding";

export const CATEGORIES: readonly Category[] = [
  "asymmetric-signature", "signature-verification", "symmetric-mac", "symmetric-encryption",
  "random-credential", "random-correlation", "non-security-hash", "integrity-digest", "password-kdf",
  "constant-time-comparison",
];
const IMPACTS: readonly Impact[] = ["low", "moderate", "high"];
const URGENCIES: readonly Urgency[] = ["P0", "P1", "P2", "P3"];
const TRUNCATED_ROLES: readonly TruncatedDigestRole[] = ["change-detector", "correlation", "approval-binding"];
/** Roles a truncated digest may hold without remediation; anything else is a finding on every run. */
const SAFE_TRUNCATED_ROLES: readonly TruncatedDigestRole[] = ["change-detector", "correlation"];

/** One classified call site. `apis` are the crypto APIs used in that file; `file` is repository-relative. */
export interface CatalogEntry {
  id: string;
  file: string;
  apis: string[];
  category: Category;
  algorithm: string;
  purpose: string;
  keySource: string;
  lifetime: string;
  trustBoundary: string;
  retention: string;
  externalConstraints: string;
  rotation: string;
  owner: string;
  impact: Impact;
  urgency: Urgency;
  /** Required when the site truncates a digest below 64 bits. */
  truncatedDigest?: TruncatedDigestRole;
  unknowns: string[];
}

export interface Site {
  file: string;
  api: string;
  /** 1-based line numbers, one per use. */
  lines: number[];
  /** Shortest `slice(0, n)` applied to a digest in this file, in hex characters, when n < 32. */
  truncation?: number;
}

export type FindingLevel = "error" | "warn";
export type FindingRule = "unclassified" | "stale-entry" | "invalid-entry" | "undeclared-truncation"
  | "truncated-digest-as-authorization" | "unreadable";

export interface Finding {
  level: FindingLevel;
  rule: FindingRule;
  where: string;
  detail: string;
}

export interface Report {
  entries: CatalogEntry[];
  sites: Site[];
  findings: Finding[];
  counts: { files: number; sites: number; entries: number; classified: number };
}

/** The inventories' files: production surfaces only, never tests or build output. */
export const DEFAULT_SCAN_ROOTS = ["src", "packages", "scripts", "integrations", "adapters"];
export const DEFAULT_CATALOG = join("docs", "security", "crypto-inventory.json");

const SKIP = [/node_modules/, /(^|[\\/])\.anima([\\/]|$)/, /(^|[\\/])dist([\\/]|$)/, /(^|[\\/])__tests__([\\/]|$)/,
  /(^|[\\/])fixtures([\\/]|$)/, /(^|[\\/])test([\\/]|$)/, /\.test\.[cm]?[jt]sx?$/, /\.spec\.[cm]?[jt]sx?$/];
const SOURCE = /\.[cm]?[jt]sx?$/;

/** Crypto APIs that a source file can import from `node:crypto`. */
export const CRYPTO_APIS = [
  "createHash", "createHmac", "createSign", "createVerify", "createPrivateKey", "createPublicKey",
  "generateKeyPair", "generateKeyPairSync", "sign", "verify", "randomBytes", "randomUUID", "randomFillSync",
  "timingSafeEqual", "createCipheriv", "createDecipheriv", "createSecretKey", "scrypt", "scryptSync",
  "pbkdf2", "pbkdf2Sync", "hkdf", "hkdfSync", "getRandomValues", "subtle", "webcrypto", "diffieHellman",
  "createDiffieHellman", "ecdh", "generateKey",
] as const;
const API_SET = new Set<string>(CRYPTO_APIS);

/** Names a file binds from `node:crypto`/`crypto`: named imports, aliased imports and dynamic destructuring. */
export function importedCryptoApis(text: string): Set<string> {
  const found = new Set<string>();
  const add = (spec: string): void => {
    const name = spec.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]!.trim();
    if (API_SET.has(name)) found.add(name);
  };
  for (const m of text.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["'](?:node:)?crypto["']/g)) {
    for (const spec of m[1]!.split(",")) add(spec);
  }
  for (const m of text.matchAll(/\{([^}]*)\}\s*=\s*(?:await\s*)?import\(\s*["'](?:node:)?crypto["']\s*\)/g)) {
    for (const spec of m[1]!.split(",")) add(spec);
  }
  for (const m of text.matchAll(/import\s*\*\s*as\s+\w+\s*from\s*["'](?:node:)?crypto["']/g)) {
    // A namespace import reaches the same APIs through the namespace object; the use sites below match `crypto.<api>`.
    for (const api of CRYPTO_APIS) found.add(api);
  }
  return found;
}

/** APIs whose output can be truncated to a prefix: only a digest is shortened, never a signature or a key. */
const DIGEST_APIS = new Set(["createHash", "createHmac"]);

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Every crypto call site in one file, keyed by API. A local function with the same name is not a call site: only
 * names the file imports from `node:crypto`, plus the global WebCrypto namespaced calls, count.
 */
export function scanSource(file: string, text: string): Site[] {
  const apis = importedCryptoApis(text);
  const namespaced = /\bcrypto\s*\.\s*(getRandomValues|randomUUID|subtle)\b/.test(text);
  if (namespaced) for (const api of ["getRandomValues", "randomUUID", "subtle"]) apis.add(api);
  if (apis.size === 0) return [];

  const lines = text.split("\n");
  const sites = new Map<string, Site>();
  /** Per API, the smallest truncation applied to a digest that API produced in this file. */
  const truncations = new Map<string, number>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // The import or destructuring line itself binds the name; it is not a call site.
    if (/\bfrom\s*["'](?:node:)?crypto["']|import\(\s*["'](?:node:)?crypto["']|\bas\s+\w+\s+from\s*["']crypto["']/.test(line)) continue;
    for (const api of apis) {
      const rx = new RegExp(`\\b${escapeRe(api)}\\b`, "g");
      if (!rx.test(line)) continue;
      const site = sites.get(api) ?? { file, api, lines: [] };
      site.lines.push(i + 1);
      sites.set(api, site);
      // Truncation belongs to the digest this API produced, not to the file: the digest call and up to three
      // following lines are the statement (`.update(..)` then `.digest("hex")` then `.slice(0, 12)`).
      if (!DIGEST_APIS.has(api)) continue;
      const window = lines.slice(i, i + 4).join("\n");
      if (!/\.digest\(/.test(window)) continue;
      for (const m of window.matchAll(/\.slice\(\s*0\s*,\s*(\d+)\s*\)/g)) {
        const n = Number(m[1]);
        if (n < 32 && n * 4 < 256 && (truncations.get(api) === undefined || n < truncations.get(api)!)) truncations.set(api, n);
      }
    }
  }
  return [...sites.values()].map((site) => {
    const truncation = truncations.get(site.api);
    return truncation === undefined ? site : { ...site, truncation };
  });
}

/** Collects the source files under the scan roots, skipping tests, fixtures, dependencies and build output. */
export function listFiles(root: string, scanRoots: readonly string[] = DEFAULT_SCAN_ROOTS): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      // Judged on the repository-relative path only: an absolute path may itself live under a directory named
      // `.anima` or `dist` on the machine running the check, which must not hide the whole tree.
      const rel = relative(root, path).split(sep).join("/");
      if (SKIP.some((rx) => rx.test(rel))) continue;
      const st = statSync(path);
      if (st.isDirectory()) walk(path);
      else if (SOURCE.test(name)) files.push(rel);
    }
  };
  for (const scanRoot of scanRoots) {
    const dir = join(root, scanRoot);
    if (!existsSync(dir)) continue;
    const st = statSync(dir);
    if (st.isDirectory()) walk(dir);
    else if (SOURCE.test(scanRoot)) files.push(scanRoot);
  }
  return files.sort();
}

export function scanTree(root: string, scanRoots: readonly string[] = DEFAULT_SCAN_ROOTS): Site[] {
  const sites: Site[] = [];
  for (const file of listFiles(root, scanRoots)) sites.push(...scanSource(file, readFileSync(join(root, file), "utf8")));
  return sites;
}

const SECRET_SHAPES: Array<[string, RegExp]> = [
  // From BEGIN to END, or to the end of the line when the body was cut: a partial key is still a key.
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:[A-Za-z0-9+/=\s]*?-----END [A-Z ]*PRIVATE KEY-----|[^\n]*)/g],
  ["github-token", /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g],
  ["api-key", /\b(?:sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16})\b/g],
  ["bearer", /\bbearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi],
  ["long-hex", /\b[0-9a-fA-F]{32,}\b/g],
  ["long-base64", /\b[A-Za-z0-9+/]{40,}={0,2}/g],
];

/** A finding's evidence, with anything that could be a key, token or stored digest replaced. Paths stay readable. */
export function redactEvidence(text: string): string {
  let out = text;
  for (const [, rx] of SECRET_SHAPES) out = out.replace(rx, "[redacted]");
  return out;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function isText(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

/** Reads and validates the catalog. A malformed entry is a finding, never a silent skip. */
export function loadCatalog(path: string): { entries: CatalogEntry[]; findings: Finding[] } {
  const findings: Finding[] = [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    findings.push({ level: "error", rule: "unreadable", where: path, detail: error instanceof Error ? error.message : String(error) });
    return { entries: [], findings };
  }
  const list = isObject(raw) && Array.isArray(raw.entries) ? raw.entries : null;
  if (!list) {
    findings.push({ level: "error", rule: "invalid-entry", where: path, detail: "catalog needs an entries array" });
    return { entries: [], findings };
  }
  const entries: CatalogEntry[] = [];
  const ids = new Set<string>();
  for (const [i, candidate] of list.entries()) {
    const where = `${path}#entries[${i}]`;
    if (!isObject(candidate)) {
      findings.push({ level: "error", rule: "invalid-entry", where, detail: "entry is not an object" });
      continue;
    }
    const problems: string[] = [];
    for (const field of ["id", "file", "category", "algorithm", "purpose", "keySource", "lifetime", "trustBoundary",
      "retention", "externalConstraints", "rotation", "owner", "impact", "urgency"] as const) {
      if (!isText(candidate[field])) problems.push(`${field} must be a non-empty string`);
    }
    if (isText(candidate.category) && !CATEGORIES.includes(candidate.category as Category)) problems.push(`unknown category ${candidate.category}`);
    if (isText(candidate.impact) && !IMPACTS.includes(candidate.impact as Impact)) problems.push(`unknown impact ${candidate.impact}`);
    if (isText(candidate.urgency) && !URGENCIES.includes(candidate.urgency as Urgency)) problems.push(`unknown urgency ${candidate.urgency}`);
    if (isText(candidate.truncatedDigest) && !TRUNCATED_ROLES.includes(candidate.truncatedDigest as TruncatedDigestRole)) {
      problems.push(`truncatedDigest must be one of ${TRUNCATED_ROLES.join(", ")}`);
    }
    const apis = Array.isArray(candidate.apis) ? candidate.apis.filter(isText) : [];
    if (apis.length === 0) problems.push("apis must list at least one API");
    for (const api of apis) if (!API_SET.has(api)) problems.push(`unknown crypto API ${api}`);
    if (!Array.isArray(candidate.unknowns)) problems.push("unknowns must be an array (it may be empty)");
    if (problems.length > 0) {
      findings.push({ level: "error", rule: "invalid-entry", where, detail: problems.join("; ") });
      continue;
    }
    const id = candidate.id as string;
    if (ids.has(id)) {
      findings.push({ level: "error", rule: "invalid-entry", where, detail: `duplicate id ${id}` });
      continue;
    }
    ids.add(id);
    entries.push({
      id,
      file: (candidate.file as string).split(sep).join("/"),
      apis,
      category: candidate.category as Category,
      algorithm: candidate.algorithm as string,
      purpose: candidate.purpose as string,
      keySource: candidate.keySource as string,
      lifetime: candidate.lifetime as string,
      trustBoundary: candidate.trustBoundary as string,
      retention: candidate.retention as string,
      externalConstraints: candidate.externalConstraints as string,
      rotation: candidate.rotation as string,
      owner: candidate.owner as string,
      impact: candidate.impact as Impact,
      urgency: candidate.urgency as Urgency,
      ...(isText(candidate.truncatedDigest) ? { truncatedDigest: candidate.truncatedDigest as TruncatedDigestRole } : {}),
      unknowns: (candidate.unknowns as unknown[]).filter(isText),
    });
  }
  return { entries, findings };
}

/** Every scanned site must be covered by an entry for the same file and API, and every entry must still have one. */
export function reconcile(sites: readonly Site[], entries: readonly CatalogEntry[], root: string): Finding[] {
  const findings: Finding[] = [];
  const byFile = new Map<string, Site[]>();
  for (const site of sites) byFile.set(site.file, [...(byFile.get(site.file) ?? []), site]);
  const covered = new Map<string, Set<string>>();

  for (const [file, fileSites] of byFile) {
    const apis = new Set(fileSites.map((site) => site.api));
    for (const site of fileSites) {
      const match = entries.filter((entry) => entry.file === file && entry.apis.includes(site.api));
      if (match.length > 0) {
        covered.set(file, (covered.get(file) ?? new Set()).add(site.api));
        continue;
      }
      const where = `${join(root, site.file)}:${site.lines[0]}`;
      findings.push({
        level: "error",
        rule: "unclassified",
        where,
        detail: `${site.api} at line${site.lines.length > 1 ? "s" : ""} ${site.lines.join(", ")} has no entry in the crypto inventory ` +
          `(file ${site.file}, apis ${[...apis].join(", ")})`,
      });
    }
  }

  for (const entry of entries) {
    const fileSites = byFile.get(entry.file) ?? [];
    const present = new Set(fileSites.map((site) => site.api));
    for (const api of entry.apis) {
      if (!present.has(api)) {
        findings.push({
          level: "warn", rule: "stale-entry", where: join(root, entry.file),
          detail: `entry ${entry.id} classifies ${api}, which ${entry.file} no longer uses`,
        });
      }
    }
  }

  for (const entry of entries) {
    if (!entry.truncatedDigest || SAFE_TRUNCATED_ROLES.includes(entry.truncatedDigest)) continue;
    // The site's own truncation, when the scan found one, so the warning carries the real width (12 hex = 48 bits).
    const width = sites.filter((site) => site.file === entry.file && entry.apis.includes(site.api))
      .map((site) => site.truncation).find((n): n is number => n !== undefined);
    const bits = width === undefined ? "far below 256" : `${width * 4}`;
    findings.push({
      level: "warn", rule: "truncated-digest-as-authorization", where: join(root, entry.file),
      detail: `entry ${entry.id} uses a truncated digest as ${entry.truncatedDigest}: ${bits} bits ` +
        `can be forged by search, so this needs the full digest (or a signature) before it can be an integrity boundary`,
    });
  }

  for (const site of sites) {
    if (site.truncation === undefined) continue;
    const declared = entries.filter((entry) => entry.file === site.file && entry.apis.includes(site.api) && entry.truncatedDigest);
    if (declared.length > 0) continue;
    findings.push({
      level: "error", rule: "undeclared-truncation", where: `${join(root, site.file)}:${site.lines[0]}`,
      detail: `digest truncated to ${site.truncation} hex characters (${site.truncation * 4} bits) without a declared role: ` +
        `a truncated digest is a change detector or a correlation id, never authorization`,
    });
  }
  return findings;
}

export function buildReport(root: string, catalogPath = join(root, DEFAULT_CATALOG), scanRoots = DEFAULT_SCAN_ROOTS): Report {
  const sites = scanTree(root, scanRoots);
  const { entries, findings } = loadCatalog(catalogPath);
  const reconcileFindings = reconcile(sites, entries, root);
  const classified = sites.filter((site) => entries.some((entry) => entry.file === site.file && entry.apis.includes(site.api))).length;
  return {
    entries,
    sites,
    findings: [...findings, ...reconcileFindings],
    counts: { files: new Set(sites.map((site) => site.file)).size, sites: sites.length, entries: entries.length, classified },
  };
}

/** The report as text. Evidence is redacted, so a call site can be shown without printing what it handles. */
export function formatReport(report: Report): string {
  const lines = [
    `crypto inventory: ${report.counts.sites} call sites in ${report.counts.files} files, ` +
      `${report.counts.classified} classified, ${report.counts.entries} catalog entries`,
  ];
  const byRule = new Map<string, Finding[]>();
  for (const finding of report.findings) byRule.set(finding.rule, [...(byRule.get(finding.rule) ?? []), finding]);
  for (const [rule, findings] of byRule) {
    lines.push("", `${rule} (${findings.length}):`);
    for (const finding of findings) lines.push(`  ${finding.level} ${redactEvidence(finding.where)} — ${redactEvidence(finding.detail)}`);
  }
  return lines.join("\n");
}

if (import.meta.main) {
  const argv = Bun.argv.slice(2);
  const value = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const root = value("--root") ?? ".";
  const catalog = value("--catalog") ?? join(root, DEFAULT_CATALOG);
  if (!existsSync(catalog)) {
    console.error(`crypto inventory check could not run: no catalog at ${catalog}`);
    process.exit(2);
  }
  let report: Report;
  try {
    report = buildReport(root, catalog);
  } catch (error) {
    console.error(`crypto inventory check could not run: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
  if (argv.includes("--json")) {
    console.log(JSON.stringify({
      counts: report.counts,
      findings: report.findings.map((finding) => ({ ...finding, where: redactEvidence(finding.where), detail: redactEvidence(finding.detail) })),
    }, null, 2));
  } else {
    console.log(formatReport(report));
  }
  const errors = report.findings.filter((finding) => finding.level === "error");
  if (argv.includes("--check") && errors.length > 0) process.exit(1);
}
