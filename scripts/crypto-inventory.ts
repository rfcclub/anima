#!/usr/bin/env bun
/**
 * Cryptographic inventory check (rfcclub/anima#768).
 *
 * The inventory lives in `docs/security/crypto-inventory.json`. One entry classifies the crypto APIs used inside one
 * enclosing symbol of one file (a function, a method or module scope) with its algorithm, purpose, key source,
 * lifetime, trust boundary, retention, external constraints, rotation and owner. This script scans the source and
 * reports every symbol/API use the inventory does not classify, so a new security-relevant use is a review failure
 * instead of an omission. It never reads keys or tokens: a finding carries a file, a line, an API name and a redacted
 * detail only.
 *
 * Scope and limits: identification is **heuristic** — file plus enclosing-symbol name plus API name, resolved from the
 * file's own `crypto` import bindings. It is coarser than a statement-level call graph: two uses of one API inside the
 * same symbol (for example two `createHash` calls in one function) share an entry, and a symbol label can be wrong
 * when a declaration is unusual. It is therefore a review aid that fails closed on *new* uses, not a proof of
 * complete call-site coverage; a human reviewer still reads the diff of a changed crypto symbol.
 *
 * Usage: bun scripts/crypto-inventory.ts [--root <dir>] [--catalog <file>] [--json] [--check]
 *   --check  exit 1 when the inventory does not cover the tree (a new use, a stale entry, an undeclared
 *            truncated digest); without it the report is informational and the exit code is 0.
 *
 * Exit code 2 means the check itself could not run; never read that as "covered".
 */

import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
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
 * What a digest truncated below 64 bits is allowed to be used for. `approval-binding` exists only so a use that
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
/**
 * A digest shortened below this many bits must declare its role. It matches the threat model: 64 bits is the
 * smallest prefix that is not searchable, so 48 bits (12 hex characters) is inside the finding and 64 is not.
 */
export const MIN_UNDECLARED_BITS = 64;

/**
 * One classified group of uses: the crypto APIs used inside named symbols of one file. `symbols` must name every
 * symbol that uses one of these APIs, exactly as the scanner reports it (`<module>` for top-level code,
 * `Class.method` inside a class). A use in a symbol this entry does not name is unclassified, even when it is the
 * same file and the same API: that is what makes a new call site a review item rather than an omission.
 */
export interface CatalogEntry {
  id: string;
  file: string;
  /** Enclosing symbols this entry classifies, verbatim from the scanner. Never empty. */
  symbols: string[];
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
  /** Required when the uses shorten a digest below 64 bits. */
  truncatedDigest?: TruncatedDigestRole;
  unknowns: string[];
}

/** One crypto API used inside one enclosing symbol of one file. */
export interface Site {
  file: string;
  api: string;
  /** Enclosing symbol label, e.g. `signAppJwt`, `OperatorController.task` or `<module>`. */
  symbol: string;
  /** The lines where this API is used inside the symbol. */
  lines: number[];
  /** Where the symbol starts (1-based), for evidence only: it is not part of the identity. */
  symbolLine: number;
  /** The shortest digest prefix this use produces, when one is measured below the declared minimum. */
  truncation?: Truncation;
}

export interface Truncation {
  /** Characters kept by the truncation. */
  length: number;
  /** Encoding of the digest as actually produced (`hex`, `base64`, `base64url`, `raw` for a Buffer). */
  encoding: DigestEncoding;
  /** Bits kept, derived from the encoding: 4 for hex, 6 for base64/base64url, 8 for a raw Buffer. */
  bits: number;
}

export type DigestEncoding = "hex" | "base64" | "base64url" | "raw";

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

/** Crypto APIs that a source file can import from `node:crypto` or reach through `crypto` (WebCrypto). */
export const CRYPTO_APIS = [
  "createHash", "createHmac", "createSign", "createVerify", "createPrivateKey", "createPublicKey",
  "generateKeyPair", "generateKeyPairSync", "sign", "verify", "randomBytes", "randomUUID", "randomFillSync",
  "timingSafeEqual", "createCipheriv", "createDecipheriv", "createSecretKey", "scrypt", "scryptSync",
  "pbkdf2", "pbkdf2Sync", "hkdf", "hkdfSync", "getRandomValues", "subtle", "webcrypto", "diffieHellman",
  "createDiffieHellman", "ecdh", "generateKey",
] as const;
const API_SET = new Set<string>(CRYPTO_APIS);

/** WebCrypto names reachable as `crypto.<api>` on the global object, without importing `node:crypto`. */
const WEB_CRYPTO_APIS = ["getRandomValues", "randomUUID", "subtle"] as const;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A binding the file itself declares, resolved from its import (never from a look-alike local function). */
interface Binding {
  /** The local name used at the call site (`createHash`, `hashOf`, `crypto.createHash`). */
  local: string;
  /** The canonical `node:crypto` API name. */
  api: string;
  /** `import` for a name the file binds from `crypto`; `global` for `crypto.<api>` on the global object. */
  from: "import" | "global";
}

/**
 * The names a file binds from `node:crypto`/`crypto`, in every form that puts the module's API in scope: named
 * imports, aliased imports (`{ createHash as hashOf }`), a default import (`import crypto from "node:crypto"`, whose
 * value is the namespace object), a namespace import (`import * as crypto`), `require(...)` as a namespace or
 * destructured (`const crypto = require("node:crypto")`, `const { createHash } = require(..)`), and dynamic
 * destructuring or namespace access (`const { randomBytes } = await import("node:crypto")`, `(await import(..)).sign`).
 * A default import of another module, or a local named `crypto`, is not the crypto module and binds nothing. Only
 * these names count as call sites.
 */
export function cryptoBindings(text: string): Binding[] {
  const bindings: Binding[] = [];
  const addNamespace = (ns: string): void => {
    for (const api of CRYPTO_APIS) bindings.push({ local: `${ns}.${api}`, api, from: "import" });
  };
  const addNamed = (spec: string): void => {
    // `{ api as local }` is the import alias; `{ api: local }` is the destructuring/require alias.
    const parts = spec.trim().replace(/^type\s+/, "").split(/\s+as\s+|\s*:\s*/);
    const api = parts[0]?.trim();
    const local = (parts[1] ?? parts[0])?.trim();
    if (api && local && API_SET.has(api)) bindings.push({ local, api, from: "import" });
  };
  const CRYPTO_MODULE = String.raw`["'](?:node:)?crypto["']`;
  // A named import may share the statement with a default import: `import crypto, { createHash } from "node:crypto"`.
  for (const m of text.matchAll(new RegExp(
    `import\\s*(?:type\\s+)?(?:[A-Za-z_$][\\w$]*\\s*,\\s*)?\\{([^}]*)\\}\\s*from\\s*${CRYPTO_MODULE}`, "g"))) {
    for (const spec of m[1]!.split(",")) addNamed(spec);
  }
  for (const m of text.matchAll(new RegExp(`\\{([^}]*)\\}\\s*=\\s*(?:await\\s+)?(?:import|require)\\(\\s*${CRYPTO_MODULE}\\s*\\)`, "g"))) {
    for (const spec of m[1]!.split(",")) addNamed(spec);
  }
  for (const m of text.matchAll(new RegExp(`import\\s*\\*\\s*as\\s+([A-Za-z_$][\\w$]*)\\s*from\\s*${CRYPTO_MODULE}`, "g"))) {
    addNamespace(m[1]!);
  }
  // A default import of `crypto` is the namespace object, not a named binding.
  for (const m of text.matchAll(new RegExp(`import\\s+([A-Za-z_$][\\w$]*)\\s*(?:,\\s*\\{[^}]*\\}\\s*)?from\\s*${CRYPTO_MODULE}`, "g"))) {
    addNamespace(m[1]!);
  }
  // `const crypto = require("node:crypto")`, including the TS `import crypto = require(..)` form.
  for (const m of text.matchAll(new RegExp(
    `(?:\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*(?:await\\s+)?require\\(|\\bimport\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*require\\()\\s*${CRYPTO_MODULE}\\s*\\)`, "g"))) {
    addNamespace(m[1] ?? m[2]!);
  }
  // WebCrypto on the global `crypto` object needs no import; a function with that name does not match `crypto.<api>`.
  for (const api of WEB_CRYPTO_APIS) bindings.push({ local: `crypto.${api}`, api, from: "global" });
  // One binding per local name and API: a namespace import and the global object can name the same call.
  const seen = new Set<string>();
  return bindings.filter((binding) => {
    const key = `${binding.local}\0${binding.api}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Canonical API names a file *imports* from `crypto`. The global `crypto.<api>` forms are not imports and are not
 * listed here; `scanSource` still counts them as uses.
 */
export function importedCryptoApis(text: string): Set<string> {
  return new Set(cryptoBindings(text).filter((binding) => binding.from === "import").map((binding) => binding.api));
}

/** APIs whose output can be truncated to a prefix: only a digest is shortened, never a signature or a key. */
const DIGEST_APIS = new Set(["createHash", "createHmac"]);

/** Bits per character of each digest encoding, so a measured prefix is real bits and not assumed hex. */
const BITS_PER_CHAR: Record<DigestEncoding, number> = { hex: 4, base64: 6, base64url: 6, raw: 8 };

/** Words that look like a declaration but are control flow or a call; they never name a scope. */
const NOT_A_NAME = new Set([
  "if", "for", "while", "switch", "catch", "with", "return", "function", "do", "else", "try", "finally",
  "await", "typeof", "new", "super", "import", "export", "yield", "case", "throw",
]);

/**
 * A `/` that begins a regular expression rather than a division, judged from the last token of the code before it:
 * after a value (`x`, `)`, `]`, a closing quote) it divides; after an operator, `(`, `,` or a keyword that expects an
 * expression (`return`) it opens a literal. Getting this wrong in either direction is visible: an unmasked literal is
 * a false use, an over-masked line loses a real one.
 */
const REGEX_PRECEDING_WORDS = new Set([
  "return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield",
  "await", "default",
]);

/** True when the code emitted so far puts a value before a `/`, so that `/` divides rather than opening a literal. */
function slashDivides(emitted: readonly string[]): boolean {
  let i = emitted.length - 1;
  while (i >= 0 && /\s/.test(emitted[i]!)) i--;
  if (i < 0) return false;
  const ch = emitted[i]!;
  // Masked text is spaces, so a finished string is reached at its quote, not inside its body. A `:` counts as a
  // value position: a `/` straight after a colon (a labelled or `case` body, an object member) is read as a
  // division, so a later `/` on the line cannot mask real code. The cost is the visible direction: a regex
  // literal written directly after a colon is not masked, so a name inside it becomes a false finding.
  if (!/[\w$)\]"'`:]/.test(ch)) return false;
  // `return /re/` and friends: the word before the `/` expects an expression, not a division.
  let start = i;
  while (start >= 0 && /[\w$]/.test(emitted[start]!)) start--;
  return !REGEX_PRECEDING_WORDS.has(emitted.slice(start + 1, i + 1).join(""));
}

/** The offset of the `/` that closes the regex literal opening at `open`, or -1 when it does not close on its line. */
function regexEnd(text: string, open: number): number {
  let inClass = false;
  for (let i = open + 1; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\n") return -1;
    if (ch === "\\") { i++; continue; }
    if (inClass) { if (ch === "]") inClass = false; continue; }
    if (ch === "[") { inClass = true; continue; }
    if (ch === "/" && i > open + 1) return i;
  }
  return -1;
}

/**
 * Replaces comment text, string/template literal text and regex-literal bodies with spaces, keeping offsets, quotes
 * and newlines. A template interpolation keeps its code, so `` `m-${randomUUID()}` `` is still a use. This is what
 * keeps an API name mentioned in a comment, a SQL string or a pattern like `const re = /createHash/;` from being
 * counted, without moving any line or column.
 */
export function maskCode(text: string): string {
  const out: string[] = [];
  let i = 0;
  /**
   * Modes: code, quoted string, template literal. A template interpolation pushes back to code and counts the
   * braces it opens, so a `}` that closes an object literal or a block inside `${ ... }` does not end the
   * interpolation early and mask the code after it as template text.
   */
  const stack: Array<{ mode: "code" | "template"; closes: string; depth: number }> = [
    { mode: "code", closes: "", depth: 0 },
  ];
  const top = () => stack[stack.length - 1]!;
  while (i < text.length) {
    const ch = text[i]!;
    const next = text[i + 1];
    const mode = top().mode;
    if (mode === "code") {
      if (ch === "/" && next === "/") {
        while (i < text.length && text[i] !== "\n") { out.push(" "); i++; }
        continue;
      }
      if (ch === "/" && next === "*") {
        out.push(" ", " "); i += 2;
        while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
          out.push(text[i] === "\n" ? "\n" : " "); i++;
        }
        if (i < text.length) { out.push(" ", " "); i += 2; }
        continue;
      }
      if (ch === "/" && !slashDivides(out)) {
        // A regular expression literal: mask the pattern, keep its delimiters and line count. A literal cannot span
        // a line, so an unterminated `/` is a division after all and is emitted as code.
        const close = regexEnd(text, i);
        if (close > 0) {
          out.push("/"); i++;
          while (i < close) { out.push(" "); i++; }
          out.push("/"); i++;
          while (i < text.length && /[a-z]/i.test(text[i]!)) { out.push(text[i]!); i++; }
          continue;
        }
      }
      if (ch === '"' || ch === "'") {
        out.push(ch); i++;
        stack.push({ mode: "code", closes: ch, depth: 0 });
        // A quoted string is masked by a nested loop until its closing quote.
        while (i < text.length && text[i] !== ch && text[i] !== "\n") {
          if (text[i] === "\\") { out.push(" "); i++; if (i < text.length) { out.push(" "); i++; } continue; }
          out.push(" "); i++;
        }
        stack.pop();
        if (i < text.length && text[i] === ch) { out.push(ch); i++; }
        continue;
      }
      if (ch === "`") { out.push(ch); i++; stack.push({ mode: "template", closes: "`", depth: 0 }); continue; }
      // A brace inside a template interpolation is ordinary code: only the `}` that matches the `${` leaves it.
      if (ch === "{" && top().closes === "}") { top().depth++; out.push(ch); i++; continue; }
      if (ch === "}" && stack.length > 1 && top().closes === "}") {
        if (top().depth > 0) { top().depth--; out.push(ch); i++; continue; }
        stack.pop(); out.push(ch); i++; continue;
      }
      out.push(ch); i++;
      continue;
    }
    // Template literal text: masked, except an interpolation, whose code is scanned again.
    if (ch === "\\") { out.push(" ", " "); i += 2; continue; }
    if (ch === "`") { out.push(ch); i++; stack.pop(); continue; }
    if (ch === "$" && next === "{") {
      out.push("$", "{"); i += 2;
      stack.push({ mode: "code", closes: "}", depth: 0 });
      continue;
    }
    out.push(ch === "\n" ? "\n" : " "); i++;
  }
  return out.join("");
}

/** A declaration that opens a named scope, anchored to the start of its line. */
const DECLARATION: RegExp[] = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]*)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]*)?=>|[A-Za-z_$][\w$]*\s*=>)/,
  /^\s*(?:public\s+|private\s+|protected\s+|static\s+|async\s+|readonly\s+|get\s+|set\s+|\*\s*)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\([^)]*\)\s*(?::\s*[^{;]+)?\{/,
];

/** A line's label may change partway through it; `from` is the 0-based column the label starts at. */
export interface LabelSegment { from: number; label: string }

/** A named scope as an interval of the masked source, with the names that contain it. */
interface Scope { name: string; start: number; end: number; parent: number }

/**
 * The enclosing-symbol label of each line, split into column segments. A declaration becomes a scope interval that
 * runs from its body (or expression) to the matching close; a use is labelled by every scope that contains it, joined
 * outermost-first. Only a named declaration labels a scope, so `if`/`for`/call blocks add nothing, and a use outside
 * any declaration is `<module>`. `maskCode` runs first, so a name in a comment or a string never opens a scope.
 */
export function symbolSegments(lines: string[]): LabelSegment[][] {
  const masked = maskCode(lines.join("\n"));
  /** Offsets where each line starts in `masked`. */
  const lineStarts: number[] = [];
  let offset = 0;
  for (const line of masked.split("\n")) { lineStarts.push(offset); offset += line.length + 1; }
  /** Bracket pairs: for each `{`, the offset of its matching `}`, and for each `}`, its opening `{`. */
  const match = new Map<number, number>();
  const open: number[] = [];
  for (let i = 0; i < masked.length; i++) {
    if (masked[i] === "{") open.push(i);
    else if (masked[i] === "}" && open.length > 0) { const from = open.pop()!; match.set(from, i); match.set(i, from); }
  }

  const scopes: Scope[] = [];
  for (let n = 0; n < lines.length; n++) {
    const lineText = masked.slice(lineStarts[n]!, lineStarts[n]! + lines[n]!.length);
    const found = DECLARATION.map((rx) => rx.exec(lineText)).find((m): m is RegExpExecArray => m !== null && !NOT_A_NAME.has(m[1]!));
    if (!found) continue;
    const name = found[1]!;
    const declStart = lineStarts[n]!;
    const declEnd = lineStarts[n]! + found[0].length;
    // A method regex already consumed its body's `{`; otherwise the body is the next `{` before any `;` at this
    // declaration's level (an expression body if there is none).
    let bodyAt = masked[declEnd - 1] === "{" ? declEnd - 1 : -1;
    // A `{` inside a parameter list (`function f(input: { a: A })`) is part of the signature, not the body: the body
    // opens at parenthesis depth 0. A `;` at that depth ends a declaration that has no body (a type member).
    let parens = 0;
    for (let i = bodyAt >= 0 ? masked.length : declEnd; i < masked.length; i++) {
      const ch = masked[i];
      if (ch === "(") parens++;
      else if (ch === ")") parens--;
      else if (parens <= 0 && ch === ";") break;
      else if (parens <= 0 && ch === "{") { bodyAt = i; break; }
      else if (parens <= 0 && ch === "}") break;
    }
    let end: number;
    if (bodyAt >= 0) end = match.get(bodyAt) ?? masked.length;
    else {
      // An expression-bodied arrow: it ends at its `;`, or at the end of the file when the `;` is missing.
      const semi = masked.indexOf(";", declEnd);
      // The body includes its terminating `;`, so a use on that character is still inside the arrow.
      end = semi < 0 ? masked.length : semi + 1;
    }
    const parent = scopes.reduce((best, scope, index) =>
      scope.start < declStart && scope.end > declEnd && (best < 0 || scope.end < scopes[best]!.end) ? index : best, -1);
    scopes.push({ name, start: declStart, end, parent });
  }

  const labelAtOffset = (at: number): string => {
    const names: string[] = [];
    // `at < scope.end`: the closing brace itself belongs to the enclosing scope, not to the scope it closes.
    for (const scope of scopes) if (scope.start <= at && at < scope.end) names.push(scope.name);
    return names.join(".") || "<module>";
  };
  return lines.map((line, n) => {
    const start = lineStarts[n]!;
    const segments: LabelSegment[] = [{ from: 0, label: labelAtOffset(start) }];
    for (let col = 1; col < line.length; col++) {
      const label = labelAtOffset(start + col);
      if (label !== segments[segments.length - 1]!.label) segments.push({ from: col, label });
    }
    return segments;
  });
}

/** The label active at `column` of `line` (1-based line and 0-based column). */
export function labelAt(segments: LabelSegment[][], line: number, column: number): string {
  const lineSegments = segments[line - 1] ?? [{ from: 0, label: "<module>" }];
  let label = lineSegments[0]!.label;
  for (const segment of lineSegments) if (segment.from <= column) label = segment.label;
  return label;
}

/**
 * Statements that only *bind* a crypto name: a named/default/namespace import, a `require(..)` namespace or
 * destructured binding, and the TS `import x = require(..)` form. Their span is blanked before matching, so the
 * import's own names are not counted as uses while a real call written on the same line still is.
 */
const BINDING_STATEMENTS: readonly RegExp[] = [
  /\bimport\s[^;\n]*?from\s*["'](?:node:)?crypto["']\s*;?/g,
  /\bimport\s+[A-Za-z_$][\w$]*\s*=\s*require\(\s*["'](?:node:)?crypto["']\s*\)\s*;?/g,
  /(?:\b(?:const|let|var)\s+)?\{[^}\n]*\}\s*=\s*(?:await\s+)?(?:import|require)\(\s*["'](?:node:)?crypto["']\s*\)\s*;?/g,
];

/** The line with every binding statement blanked, so only the code beside it is matched. */
function withoutBindings(rawLine: string, maskedLine: string): string {
  const out = [...maskedLine];
  for (const rx of BINDING_STATEMENTS) {
    for (const m of rawLine.matchAll(rx)) {
      const start = m.index ?? 0;
      for (let k = start; k < start + m[0].length && k < out.length; k++) if (out[k] !== "\n") out[k] = " ";
    }
  }
  return out.join("");
}

/** How many lines after the digest's own line a statement may continue; a chain longer than this is pathological. */
const DIGEST_STATEMENT_LINES = 200;

/**
 * The statement that holds a `digest()`: the lines from the call up to the `;` that ends it at its own bracket depth.
 * The window is not a fixed small number of lines, so a chain broken across many lines (one `.update` per line) is
 * still read, and a multi-line `.digest(...)` argument list is not cut off before its closing parenthesis. The
 * structure (where the call is, where the statement ends) is read from the masked lines, so a bracket inside a string
 * argument cannot end the statement early; the text returned is the raw source, because the encoding argument is a
 * string literal the mask would have blanked.
 */
function digestStatement(lines: string[], maskedLines: string[], start: number): { text: string; digestAt: number } | null {
  const parts: string[] = [];
  let offset = 0;
  let digestAt = -1;
  let depth = 0;
  for (let i = start; i < Math.min(lines.length, start + DIGEST_STATEMENT_LINES); i++) {
    const masked = maskedLines[i] ?? "";
    if (digestAt < 0) {
      const m = /\.digest\s*\(/.exec(masked);
      if (m) digestAt = offset + m.index;
    }
    for (const ch of masked) {
      if (ch === "(" || ch === "[" || ch === "{") depth++;
      else if (ch === ")" || ch === "]" || ch === "}") depth--;
    }
    parts.push(lines[i]!);
    offset += (lines[i] ?? "").length + 1;
    // The statement ends at a `;` with every bracket it opened closed, or when a bracket closes past its start.
    if (digestAt >= 0 && depth <= 0 && /;\s*$/.test(masked)) break;
    if (digestAt >= 0 && depth < 0) break;
  }
  if (digestAt < 0) return null;
  return { text: parts.join("\n"), digestAt };
}

/** The digest encoding the `.digest(..)` call starting at `at` actually produces. */
export function digestEncoding(text: string, at: number): DigestEncoding {
  // A trailing comma (`digest(\n  "hex",\n)`) is the same call; the argument may also be on its own line.
  const m = /\.digest\s*\(\s*(?:["'](hex|base64|base64url|latin1)["']\s*,?\s*)?\)/.exec(text.slice(at));
  const encoding = m?.[1];
  if (encoding === "hex" || encoding === "base64" || encoding === "base64url") return encoding;
  // No argument (or `latin1`) yields a Buffer, whose `.slice(0, n)` keeps n bytes.
  return "raw";
}

/**
 * The prefix a `.slice`/`.substring`/`.substr` keeps directly after this digest call, in bits for the encoding that
 * call actually produces. A prefix of at least `MIN_UNDECLARED_BITS` is not reported: 32 hex characters is 128 bits.
 * Comment and literal text is masked before the search, so only a shortening applied to the value counts.
 */
export function digestTruncation(text: string, at: number): Truncation | undefined {
  // The structure is located on the masked text, so a `.slice(0, n)` written inside a string, a template or a
  // comment after the digest is not read as the digest's own shortening, and a comment between `.digest(..)` and
  // `.slice(..)` does not break the match. Offsets are preserved, so `at` and `close` are the raw positions.
  const masked = maskCode(text);
  const tail = masked.slice(at);
  // The digest call's own closing parenthesis, matched by depth so a nested call in its argument does not end it.
  const open = tail.indexOf("(");
  if (open < 0) return undefined;
  let depth = 0;
  let close = -1;
  for (let i = open; i < tail.length; i++) {
    if (tail[i] === "(") depth++;
    else if (tail[i] === ")" && --depth === 0) { close = i; break; }
  }
  if (close < 0) return undefined;
  // The encoding argument is a string literal, which the mask blanks, so it is read from the raw call text.
  const encoding = digestEncoding(text.slice(at, at + close + 1), 0);
  // The shortening must apply to this digest's value: it follows the `.digest(..)` call, across whitespace and
  // comments (already masked) only.
  const m = /^\s*\.(?:slice|substring|substr)\(\s*0\s*,\s*(\d+)\s*\)/.exec(tail.slice(close + 1));
  if (!m) return undefined;
  const length = Number(m[1]);
  const bits = length * BITS_PER_CHAR[encoding];
  if (bits >= MIN_UNDECLARED_BITS) return undefined;
  return { length, encoding, bits };
}

/**
 * Every crypto use in one file, grouped by API and enclosing symbol. Only names the file binds from `crypto` (with
 * their resolved local aliases) plus the global `crypto.<api>` forms count; a look-alike local function does not.
 * Two uses of one API in one symbol share a site; the same API in another symbol is a separate site.
 */
export function scanSource(file: string, text: string): Site[] {
  const bindings = cryptoBindings(text);
  if (bindings.length === 0) return [];

  const rawLines = text.split("\n");
  const maskedLines = maskCode(text).split("\n");
  const segments = symbolSegments(rawLines);
  const sites = new Map<string, Site>();
  const truncated = new Map<string, Truncation>();
  for (let i = 0; i < maskedLines.length; i++) {
    const maskedLine = maskedLines[i]!;
    if (maskedLine.trim() === "") continue;
    // Only the binding statement's own span is blanked: a use written on the same line is still counted.
    const line = withoutBindings(rawLines[i]!, maskedLine);
    if (line.trim() === "") continue;
    // Longest local name first, so `crypto.createHash` is matched before a bare `createHash` binding would be.
    for (const binding of [...bindings].sort((a, b) => b.local.length - a.local.length)) {
      const rx = new RegExp(`(?<![\\w$.])${escapeRe(binding.local)}(?![\\w$])`, "g");
      for (const match of line.matchAll(rx)) {
        const symbol = labelAt(segments, i + 1, match.index ?? 0);
        const key = `${binding.api}\0${symbol}`;
        const site = sites.get(key) ?? { file, api: binding.api, symbol, lines: [], symbolLine: i + 1 };
        if (!site.lines.includes(i + 1)) site.lines.push(i + 1);
        sites.set(key, site);

        if (!DIGEST_APIS.has(binding.api)) continue;
        const statement = digestStatement(rawLines, maskedLines, i);
        if (!statement) continue;
        const truncation = digestTruncation(statement.text, statement.digestAt);
        if (!truncation) continue;
        const previous = truncated.get(key);
        if (!previous || truncation.bits < previous.bits) truncated.set(key, truncation);
      }
    }
  }
  return [...sites.values()].map((site) => {
    const truncation = truncated.get(`${site.api}\0${site.symbol}`);
    const symbolLine = Math.min(...site.lines);
    return truncation === undefined ? { ...site, symbolLine } : { ...site, symbolLine, truncation };
  });
}

/** True when `path` physically resolves inside `root`; a symlink that escapes the checkout is not walked. */
function insideRoot(root: string, path: string): boolean {
  try {
    const realRoot = realpathSync(root);
    const real = realpathSync(path);
    return real === realRoot || real.startsWith(realRoot + sep);
  } catch {
    return false;
  }
}

/**
 * Collects the source files under the scan roots. Only regular files and directories physically inside `root` are
 * walked: a symlink is never followed and an entry that is neither (a socket, a device, a broken link) is skipped
 * instead of being traversed.
 */
export function listFiles(root: string, scanRoots: readonly string[] = DEFAULT_SCAN_ROOTS): string[] {
  const files: string[] = [];
  if (!insideRoot(root, root)) return files;
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      // `isFile()`/`isDirectory()` are false for symlinks, sockets and devices: skip rather than follow.
      if (!entry.isFile() && !entry.isDirectory()) continue;
      const path = join(dir, entry.name);
      if (!insideRoot(root, path)) continue;
      // Judged on the repository-relative path only: an absolute path may itself live under a directory named
      // `.anima` or `dist` on the machine running the check, which must not hide the whole tree.
      const rel = relative(root, path).split(sep).join("/");
      if (SKIP.some((rx) => rx.test(rel))) continue;
      if (entry.isDirectory()) walk(path);
      else if (SOURCE.test(entry.name)) files.push(rel);
    }
  };
  for (const scanRoot of scanRoots) {
    const dir = join(root, scanRoot);
    if (!existsSync(dir)) continue;
    if (!insideRoot(root, dir)) continue;
    const rel = relative(root, dir).split(sep).join("/");
    if (SOURCE.test(scanRoot)) {
      files.push(scanRoot);
      continue;
    }
    walk(rel === "" ? root : dir);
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
  const keys = new Set<string>();
  for (const [i, candidate] of list.entries()) {
    const where = `${path}#entries[${i}]`;
    if (!isObject(candidate)) {
      findings.push({ level: "error", rule: "invalid-entry", where, detail: "entry is not an object" });
      continue;
    }
    const problems: string[] = [];
    for (const field of ["id", "file", "category", "algorithm", "purpose", "keySource", "lifetime",
      "trustBoundary", "retention", "externalConstraints", "rotation", "owner", "impact", "urgency"] as const) {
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
    const symbols = Array.isArray(candidate.symbols) ? candidate.symbols.filter(isText) : [];
    if (symbols.length === 0) problems.push("symbols must list at least one enclosing symbol");
    for (const api of apis) if (!API_SET.has(api)) problems.push(`unknown crypto API ${api}`);
    if (!Array.isArray(candidate.unknowns)) problems.push("unknowns must be an array (it may be empty)");
    if (problems.length > 0) {
      findings.push({ level: "error", rule: "invalid-entry", where, detail: problems.join("; ") });
      continue;
    }
    const id = candidate.id as string;
    const file = (candidate.file as string).split(sep).join("/");
    if (ids.has(id)) {
      findings.push({ level: "error", rule: "invalid-entry", where, detail: `duplicate id ${id}` });
      continue;
    }
    for (const symbol of symbols) {
      for (const api of apis) {
        const key = `${file}\0${symbol}\0${api}`;
        if (keys.has(key)) problems.push(`${api} in ${file} ${symbol} is classified twice`);
        keys.add(key);
      }
    }
    if (problems.length > 0) {
      findings.push({ level: "error", rule: "invalid-entry", where, detail: problems.join("; ") });
      continue;
    }
    ids.add(id);
    entries.push({
      id,
      file,
      symbols,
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

const siteKey = (file: string, symbol: string, api: string): string => `${file}\0${symbol}\0${api}`;
const entryFor = (entries: readonly CatalogEntry[], file: string, symbol: string, api: string): CatalogEntry | undefined =>
  entries.find((entry) => entry.file === file && entry.symbols.includes(symbol) && entry.apis.includes(api));

/**
 * Every scanned use must be covered by an entry for the same file, symbol and API, and every entry must still have
 * one. A new use in a symbol the catalog classifies (a second `createHash` in the same function, a new `sign`) is a
 * new API in that symbol and is reported; a new use of an already-classified API in another function is reported too,
 * because it has a different symbol.
 */
export function reconcile(sites: readonly Site[], entries: readonly CatalogEntry[], root: string): Finding[] {
  const findings: Finding[] = [];

  for (const site of sites) {
    if (entryFor(entries, site.file, site.symbol, site.api)) continue;
    findings.push({
      level: "error",
      rule: "unclassified",
      where: `${join(root, site.file)}:${site.lines[0]}`,
      detail: `${site.api} in ${site.file} ${site.symbol} (line${site.lines.length > 1 ? "s" : ""} ${site.lines.join(", ")}) ` +
        `has no entry in the crypto inventory for that file, symbol and API`,
    });
  }

  const present = new Set(sites.map((site) => siteKey(site.file, site.symbol, site.api)));
  for (const entry of entries) {
    for (const symbol of entry.symbols) {
      for (const api of entry.apis) {
        if (present.has(siteKey(entry.file, symbol, api))) continue;
        findings.push({
          level: "warn", rule: "stale-entry", where: join(root, entry.file),
          detail: `entry ${entry.id} classifies ${api} in ${symbol}, which ${entry.file} no longer uses there`,
        });
      }
    }
  }

  for (const entry of entries) {
    if (!entry.truncatedDigest || SAFE_TRUNCATED_ROLES.includes(entry.truncatedDigest)) continue;
    // The measured prefix of this symbol's digest, when the scan found one, so the warning carries the real width.
    const truncation = sites
      .filter((site) => site.file === entry.file && entry.symbols.includes(site.symbol) && entry.apis.includes(site.api))
      .map((site) => site.truncation)
      .find((t): t is Truncation => t !== undefined);
    const bits = truncation === undefined ? "unknown" : `${truncation.bits}`;
    const measured = truncation === undefined
      ? "the measured prefix width is unknown"
      : `${bits} bits (${truncation.length} ${truncation.encoding === "raw" ? "bytes" : `${truncation.encoding} characters`})`;
    findings.push({
      level: "warn", rule: "truncated-digest-as-authorization", where: join(root, entry.file),
      detail: `entry ${entry.id} uses a truncated digest as ${entry.truncatedDigest}: ${measured} ` +
        `can be forged by search, so this needs the full digest (or a signature) before it can be an integrity boundary`,
    });
  }

  for (const site of sites) {
    if (!site.truncation) continue;
    const declared = entryFor(entries, site.file, site.symbol, site.api);
    if (declared?.truncatedDigest) continue;
    findings.push({
      level: "error", rule: "undeclared-truncation", where: `${join(root, site.file)}:${site.lines[0]}`,
      detail: `digest truncated to ${site.truncation.bits} bits (${site.truncation.length} ` +
        `${site.truncation.encoding === "raw" ? "bytes" : `${site.truncation.encoding} characters`}) ` +
        `in ${site.file} ${site.symbol} without a declared role: a truncated digest is a change detector or a ` +
        `correlation id, never authorization`,
    });
  }
  return findings;
}

export function buildReport(root: string, catalogPath = join(root, DEFAULT_CATALOG), scanRoots = DEFAULT_SCAN_ROOTS): Report {
  const sites = scanTree(root, scanRoots);
  const { entries, findings } = loadCatalog(catalogPath);
  const reconcileFindings = reconcile(sites, entries, root);
  const classified = sites.filter((site) => entryFor(entries, site.file, site.symbol, site.api) !== undefined).length;
  return {
    entries,
    sites,
    findings: [...findings, ...reconcileFindings],
    counts: { files: new Set(sites.map((site) => site.file)).size, sites: sites.length, entries: entries.length, classified },
  };
}

/** The report as text. Evidence is redacted, so a use can be shown without printing what it handles. */
export function formatReport(report: Report): string {
  const lines = [
    `crypto inventory: ${report.counts.sites} crypto uses in ${report.counts.files} files, ` +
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
