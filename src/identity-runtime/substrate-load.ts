import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { glob } from "glob";
import { load as parseYaml } from "js-yaml";
import type { TrustLevel } from "../substrate/substrate-adapter";

/**
 * On-demand substrate loading for a client that does not share this host.
 *
 * The projection carries virtual ids (`<agent>/<path relative to the substrate
 * root>`), never real paths. This port turns those ids back into content, and
 * is the only way a remote client may read a substrate file: a file the
 * substrate map does not declare, or one whose resolved path leaves the
 * declared root, is refused.
 */

export interface SubstrateMappingEntry {
  /** `<agent>/<path relative to the substrate root>`; the only name a client sees. */
  id: string;
  scope: string;
  trust: TrustLevel;
  /** Bytes on disk at mapping time; a hint for the client's own budgeting. */
  size: number;
}

export interface SubstrateFile {
  id: string;
  scope: string;
  trust: TrustLevel;
  content: string;
}

export interface SubstrateLoaderPort {
  /** The substrate root this loader serves; the single source of truth for path rewriting. */
  root(): string;
  /**
   * The virtual mapping: declared files in the granted scopes only, no
   * absolute path, no root. An empty grant lists nothing (default deny).
   */
  mapping(allowedScopes: readonly string[]): Promise<SubstrateMappingEntry[]>;
  /** One declared file by virtual id, after containment and a scope grant. */
  load(id: string, allowedScopes: readonly string[]): Promise<SubstrateFile>;
}

export interface MappedSubstrateLoaderOptions {
  mapContent: string;
  /** Test-only override; defaults to the map's own root. */
  rootOverride?: string;
}

/** A single load is bounded so one request cannot stream an arbitrary file. */
export const MAX_SUBSTRATE_LOAD_BYTES = 256 * 1024;

interface DeclaredPath {
  scope: string;
  trust: TrustLevel;
  pattern: string;
}

interface SubstrateMapShape {
  agent_id: string;
  root: string;
  scopes: Record<string, { sources?: Array<{ type: string; paths?: string[]; trust: TrustLevel }> }>;
}

const GLOB_CHARS = /[*?{}[\]]/;

export function mappedSubstrateLoader(options: MappedSubstrateLoaderOptions): SubstrateLoaderPort {
  const map = parseMap(options.mapContent);
  const agentId = map.agent_id;
  const root = resolve(options.rootOverride ?? resolveHome(map.root));
  const realRoot = safeRealpath(root);
  const declared = declaredPaths(map);
  const mappingCache = new Map<string, { scopes: Map<string, TrustLevel>; real: string }>();
  /** Declared paths whose resolved target leaves the root: named, but never listed or served. */
  const escaped = new Set<string>();

  /**
   * Resolve one declared pattern to the files it names under the root. Each
   * match keeps its matched path (the id the map declares) and its realpath
   * (the containment check), because a symlink can differ between the two.
   */
  const expand = (pattern: string): Array<{ matched: string; real: string }> => {
    if (isAbsolute(pattern) || hasTraversal(pattern)) return [];
    const absolute = join(root, pattern);
    const target = GLOB_CHARS.test(pattern) ? absolute : expandDirectory(absolute);
    try {
      return glob.sync(target, { nodir: true, absolute: true })
        .map((matched) => ({ matched, real: safeRealpath(matched) }));
    } catch {
      // An unreadable or malformed declared path resolves to nothing; the
      // error may name a host path, which must not reach the client.
      return [];
    }
  };

  const refreshMapping = (): void => {
    mappingCache.clear();
    escaped.clear();
    const matches: Array<{
      id: string;
      scope: string;
      trust: TrustLevel;
      real: string;
      canonical: string;
    }> = [];
    for (const entry of declared) {
      for (const { matched, real } of expand(entry.pattern)) {
        const matchedRelative = relativeTo(matched, root);
        if (!matchedRelative) continue;
        matches.push({
          id: `${agentId}/${matchedRelative}`,
          scope: entry.scope,
          trust: entry.trust,
          real,
          // What the matched path would be if no component were a symlink.
          canonical: join(realRoot, matchedRelative),
        });
      }
    }
    // A symlink may only serve a target that is itself declared, without a
    // symlink, in the same scope. Scope is the authorization boundary, so a
    // symlink in a granted scope must not reach a file declared only in a
    // scope the lease does not hold.
    const declaredReals = new Map<string, Set<string>>();
    for (const match of matches) {
      if (match.real !== match.canonical) continue;
      const reals = declaredReals.get(match.scope) ?? new Set<string>();
      reals.add(match.real);
      declaredReals.set(match.scope, reals);
    }
    for (const { id, scope, trust, real } of matches) {
      if (!existsSync(real)) {
        // Gone (a dangling symlink): not declared, never an escape.
        continue;
      }
      if (!isInside(real, realRoot)) {
        // A declared path that resolves outside the root (`..` through a
        // symlink, a mount): record it so load() refuses loudly instead of
        // reporting it as merely undeclared.
        escaped.add(id);
        continue;
      }
      if (!declaredReals.get(scope)?.has(real)) {
        // Inside the root, but the real file is undeclared (`link.md ->
        // ../private.env`), declared only by another scope, or gone (a
        // dangling symlink): the name is not a declared file in its own right,
        // so it is not listed and cannot be loaded.
        continue;
      }
      // A file declared by several scopes keeps the first (map order) scope, the highest trust.
      const existing = mappingCache.get(id);
      if (existing) {
        // Trust is kept per declaring scope; a scope declared twice keeps its higher level.
        existing.scopes.set(scope, higherTrust(existing.scopes.get(scope), trust));
      } else {
        mappingCache.set(id, { scopes: new Map([[scope, trust]]), real });
      }
    }
  };

  /** Authorized and declared files only; every host path stays on this side. */
  const listing = (allowedScopes: readonly string[]): SubstrateMappingEntry[] => {
    refreshMapping();
    return [...mappingCache.entries()]
      .map(([id, meta]) => ({ id, meta, scope: grantedScope(meta.scopes, allowedScopes) }))
      .filter((item): item is typeof item & { scope: string } => item.scope !== undefined)
      .map(({ id, meta, scope }) => ({ id, scope, trust: meta.scopes.get(scope)!, size: sizeOf(meta.real) }))
      .sort((a, b) => a.id.localeCompare(b.id));
  };

  return {
    root: () => root,

    async mapping(allowedScopes) {
      return listing(allowedScopes);
    },

    async load(id, allowedScopes) {
      refreshMapping();
      const meta = mappingCache.get(id);
      if (!meta) {
        // Declared by the map but resolving elsewhere (symlink, mount): the
        // real file is not the one the map meant, so refuse.
        if (escaped.has(id)) throw new Error(`substrate file escapes the substrate root: ${id}`);
        throw new Error(`substrate file is not declared: ${id}`);
      }
      const scope = grantedScope(meta.scopes, allowedScopes);
      if (scope === undefined) {
        throw new Error(`substrate read is not granted: ${id}`);
      }
      const size = sizeOf(meta.real);
      if (size > MAX_SUBSTRATE_LOAD_BYTES) {
        throw new Error(`substrate file exceeds ${MAX_SUBSTRATE_LOAD_BYTES} bytes: ${id}`);
      }
      // Read failures (deleted between mapping and read, EACCES) are reported by
      // virtual id only: an absolute host path must never reach the client.
      let content: string;
      try {
        content = await Bun.file(meta.real).text();
      } catch {
        throw new Error(existsSync(meta.real)
          ? `substrate file is unreadable: ${id}`
          : `substrate file is not declared: ${id}`);
      }
      // The response path gets the same rewrite as the projection, so a file body
      // that names host paths never carries them to the client.
      const rewriter = rewriterFromEntries(listing(allowedScopes), agentId, root);
      return {
        id,
        scope,
        trust: meta.scopes.get(scope)!,
        content: rewriteProjectionPaths(content, rewriter, root),
      };
    },
  };
}

/**
 * The mapping a compile needs to rewrite real paths: virtual id lookup by the
 * real path a projection mentions. Rebuilt per compile, so it always follows
 * the substrate map on disk.
 */
export interface SubstratePathRewriter {
  /** The virtual id for a real path, or undefined when the map does not declare it. */
  virtualIdFor(realPath: string): string | undefined;
  /**
   * The longest declared file whose host path begins at `start` in `text` (the
   * text there already starts with `root`), or undefined. A declared path is
   * evidence the map owns, so it is matched verbatim rather than guessed by the
   * span rule, which only sees letter case and slashes.
   */
  declaredPathAt(text: string, start: number, root: string): { end: number; id: string } | undefined;
}

export function buildPathRewriter(
  loader: SubstrateLoaderPort,
  agentId: string,
  substrateRoot: string,
  allowedScopes: readonly string[],
): Promise<SubstratePathRewriter> {
  return loader.mapping(allowedScopes).then((entries) => rewriterFromEntries(entries, agentId, substrateRoot));
}

function rewriterFromEntries(
  entries: readonly SubstrateMappingEntry[],
  agentId: string,
  substrateRoot: string,
): SubstratePathRewriter {
  const realRoot = safeRealpath(resolve(substrateRoot));
  const byPath = new Map(entries.map((entry) => [
    safeRealpath(join(realRoot, entry.id.slice(agentId.length + 1))),
    entry.id,
  ]));
  // Longest first, so a path with spaces wins over a shorter declared prefix.
  const declared = entries
    .map((entry) => ({ relative: entry.id.slice(agentId.length + 1), id: entry.id }))
    .sort((a, b) => b.relative.length - a.relative.length);
  return {
    virtualIdFor(realPath: string): string | undefined {
      return byPath.get(safeRealpath(resolve(realPath)));
    },
    declaredPathAt(text: string, start: number, root: string) {
      for (const { relative, id } of declared) {
        const candidate = join(root, relative);
        if (!text.startsWith(candidate, start)) continue;
        // A declared file ends at a boundary: a word character (any script, not
        // just ASCII), a slash or a dash after it names a different path. A
        // period followed by a word character is a longer extension
        // (`plain.md.bak`), not a sentence end.
        const after = start + candidate.length;
        const next = String.fromCodePoint(text.codePointAt(after) ?? 0) || undefined;
        if (after < text.length && next !== undefined && /[\p{L}\p{N}\p{M}_~\\/-]/u.test(next)) continue;
        if (next === "." && /[\p{L}\p{N}\p{M}_]/u.test(String.fromCodePoint(text.codePointAt(after + 1) ?? 0))) continue;
        return { end: start + candidate.length, id };
      }
      return undefined;
    },
  };
}

const UNDECLARED_PATH = "[undeclared substrate path]";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Build the path-span tail shared by the substrate-root and home-directory
 * patterns. For undeclared paths no mapping evidence exists, so the rule
 * over-captures conservatively: it allows intra-word apostrophes, balanced
 * parenthesized segments, and multi-word single-space continuations on the same
 * line that reach a path separator before whitespace, quotes, closing brackets,
 * or newlines, regardless of letter case (so lowercase and multi-space names
 * like `Bob's notes/confidential`, `team (old)/budget`, or
 * `2026 Q1 reports/acme/summary.docx` are hidden too).
 * Over-capture stops at outer quotes/unmatched `)`, double spaces, newlines,
 * sentence/clause punctuation before a space (`[.,;:?!] `) unless the next token reaches a slash before whitespace, a leading `/` or
 * `\` immediately after a space, or any stop token (substrate roots, home
 * directory, or `://`) appearing before the slash or at the slash itself (for
 * example `x-<home>/y`). Requires the `u` flag on the enclosing RegExp.
 */
function buildPathSpanTail(stopTokens: readonly string[]): string {
  const stop = stopTokens.map(escapeRegExp).join("|");
  const stopGuard = stop ? `(?!${stop})` : "";
  const segChar = `[^\\s"'\`<>()\\]/\\\\]`;
  const apostrophe = `'(?=[\\p{L}\\p{N}_-])`;
  const parenGroup = `\\((?:${stopGuard}[^"'\`<>()\\r\\n])*\\)`;
  const nonSpaceUnit = `[/\\\\]|${segChar}|${apostrophe}|${parenGroup}`;
  const space = `(?:(?<![.,;:?!])|(?<=[.,;:?!])(?=[ ][^\\s/\\\\]*[/\\\\])) (?![\\s/\\\\])`;
  const spaceWord = `(?:${stopGuard}${segChar}|${apostrophe}|${parenGroup})+`;
  const spaceContinuation = `${space}${spaceWord}(?:${space}${spaceWord})*${stopGuard}[/\\\\]`;
  return `(?:[/\\\\](?:${nonSpaceUnit}|${spaceContinuation})*)?`;
}

/**
 * Replace host paths in a compiled prompt: `~/` forms are expanded to the home
 * directory first, a declared file under the substrate root becomes its virtual
 * id, and anything else under the substrate root or the home directory (the
 * bare home directory included) becomes a fixed placeholder. Other absolute
 * host paths (for example /opt or /var) are not rewritten.
 */
export function rewriteProjectionPaths(
  prompt: string,
  rewriter: SubstratePathRewriter,
  substrateRoot: string,
): string {
  const home = homedir();
  const hasHome = home.length > 1;
  const roots = [...new Set([resolve(substrateRoot), safeRealpath(resolve(substrateRoot))])]
    .sort((a, b) => b.length - a.length);
  const stopTokens = [...roots, ...(hasHome ? [home] : []), "://"]
    .sort((a, b) => b.length - a.length);
  const pathTail = buildPathSpanTail(stopTokens);
  let result = hasHome ? prompt.replace(/(?<![\w./~])~(?=[\\/])/g, () => home) : prompt;
  // Hold substituted virtual ids behind a slash-free marker until all passes
  // finish, so a later root/home span cannot swallow a preceding virtual id
  // (virtual ids contain `/` and can start with lowercase).
  let marker = "[#sid:";
  while (result.includes(marker)) marker += "#";
  const virtualIds: string[] = [];
  const holdVirtualId = (id: string): string => `${marker}${virtualIds.push(id) - 1}]`;
  const restoreVirtualIds = (text: string): string =>
    virtualIds.length === 0
      ? text
      : text.replace(new RegExp(`${escapeRegExp(marker)}(\\d+)\\]`, "g"), (_, i) => virtualIds[Number(i)]!);
  for (const root of roots) {
    const pattern = new RegExp(`${escapeRegExp(root)}(?![\\w~-])${pathTail}`, "gu");
    let out = "";
    let last = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(result)) !== null) {
      const start = match.index;
      // A path the map declares is resolved from the mapping, not from the
      // span rule: `reads <root>/notes/plain.md 2026/12/20` keeps the file as
      // its virtual id and the date as prose.
      const declared = rewriter.declaredPathAt(result, start, root);
      if (declared) {
        out += result.slice(last, start) + holdVirtualId(declared.id);
        last = declared.end;
        pattern.lastIndex = declared.end;
        continue;
      }
      const trimmed = match[0].replace(/[.,:;?!]+$/, "");
      const tail = match[0].slice(trimmed.length);
      const virtualId = rewriter.virtualIdFor(trimmed);
      out += result.slice(last, start) + (virtualId ? holdVirtualId(virtualId) : UNDECLARED_PATH) + tail;
      last = start + match[0].length;
    }
    result = out + result.slice(last);
  }
  if (!hasHome) return restoreVirtualIds(result);
  const homePattern = new RegExp(
    `(?<![\\w~])${escapeRegExp(home)}(?![\\w~-]|\\.\\w)${pathTail}`,
    "gu",
  );
  return restoreVirtualIds(result.replace(homePattern, (match) => {
    const trimmed = match.replace(/[.,:;?!]+$/, "");
    return `${UNDECLARED_PATH}${match.slice(trimmed.length)}`;
  }));
}

/** The first declaring scope (map order) that the lease holds, if any. */
function grantedScope(declaring: ReadonlyMap<string, TrustLevel>, allowed: readonly string[]): string | undefined {
  for (const scope of declaring.keys()) if (allowed.includes(scope)) return scope;
  return undefined;
}

function parseMap(mapContent: string): SubstrateMapShape {
  const trimmed = mapContent.trimStart();
  if (!trimmed.startsWith("{")) {
    const parsed = parseYaml(mapContent) as SubstrateMapShape;
    if (!parsed || typeof parsed !== "object") throw new Error("substrate map is not an object");
    return parsed;
  }
  const parsed = JSON.parse(mapContent) as SubstrateMapShape;
  if (!parsed || typeof parsed !== "object") throw new Error("substrate map is not an object");
  return parsed;
}

function declaredPaths(map: SubstrateMapShape): DeclaredPath[] {
  const result: DeclaredPath[] = [];
  if (!map.agent_id) throw new Error("substrate map agent_id is required");
  for (const [scope, config] of Object.entries(map.scopes ?? {})) {
    for (const source of config.sources ?? []) {
      for (const pattern of source.paths ?? []) {
        if (isAbsolute(pattern) || hasTraversal(pattern)) continue;
        result.push({ scope, trust: source.trust ?? "low", pattern });
      }
    }
  }
  return result;
}

function expandDirectory(absolute: string): string {
  try {
    if (statSync(absolute).isDirectory()) return join(absolute, "**", "*");
  } catch {
    // A literal path that does not exist resolves to nothing.
  }
  return absolute;
}

function hasTraversal(pattern: string): boolean {
  return pattern.split(/[\\/]/).some((part) => part === ".." || part === "~");
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // A path that does not exist cannot be inside the root; return it unchanged
    // so every containment check still refuses it.
    return path;
  }
}

function relativeTo(absolute: string, root: string): string | undefined {
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return absolute.startsWith(prefix) ? absolute.slice(prefix.length) : undefined;
}

function isInside(absolute: string, root: string): boolean {
  return absolute === root || absolute.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

function sizeOf(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function higherTrust(a: TrustLevel | undefined, b: TrustLevel): TrustLevel {
  const order: TrustLevel[] = ["low", "medium", "high"];
  if (!a) return b;
  return order[Math.max(order.indexOf(a), order.indexOf(b))];
}

function resolveHome(input: string): string {
  if (input.startsWith("~/")) return join(process.env.HOME ?? "/", input.slice(2));
  return input;
}
