import { basename, dirname, isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { readdir, readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import yaml from "js-yaml";
import { CARTRIDGE_CATEGORIES } from "./loader";
import type { CartridgeCategory } from "./loader";
import type { MemoryScope } from "../memory/contract";
import {
  isCanonicalSubstrateScope,
  type CanonicalSubstrateScope,
} from "../identity-runtime/contract/scope-mapper.ts";
import { CARTRIDGE_KINDS } from "./types";
import type { CartridgeMemoryPolicy, CartridgeKind, RetrievalPolicy } from "./types";
import { estimateTokens } from "../utils/tokens";
import { declineMessage, evalAllowsOnDemand, readSkillEval } from "../skills/eval-store";
import { ACTIVATE_TOOL, type SkillCatalogBuilder } from "../skills/activation";
export { estimateTokens };

export type CartridgeScope = "shared" | "agent" | "pluggable" | "dynamic";

/**
 * Text placed once before the first catalog line served in a turn. A catalog line is
 * only useful if the agent is told what it is and which tool loads the body: without
 * this header the body sits behind a list nothing tells the model how to resolve.
 */
const SKILL_CATALOG_HEADER =
  "## On-demand skills\n\n" +
  "These skills are loaded on demand: only the name and description are shown. " +
  `Call the \`${ACTIVATE_TOOL}\` tool with the skill's name from this list to load its body, then follow it.`;

/** How a declared skill enters the prompt: inlined always, or as a catalog entry once an eval passes. */
export type SkillActivationMode = "inline" | "on-demand";
export const SKILL_ACTIVATION_MODES: readonly SkillActivationMode[] = ["inline", "on-demand"];

/** Options that affect how a cartridge expands. `model` decides which stored eval the gate reads. */
export interface ExpandOptions {
  /** The model the turn runs on. Without it a stored eval cannot be checked, so nothing goes on-demand. */
  model?: string;
  /** The provider the turn runs on; a stored eval is keyed by provider too when known. */
  provider?: string;
  /**
   * Where a served catalog line is recorded. Without a builder the turn has no way
   * to load a body, so every skill stays inlined: a catalog line is never served
   * into a prompt that cannot activate it.
   */
  catalog?: SkillCatalogBuilder;
}

interface ResolvedSkill {
  path: string;
  /** The skill's own name: frontmatter `name`, else the file or directory name. */
  name: string;
  description: string;
  body: string;
}

/** The name a skill file goes by when its frontmatter does not declare one. */
function skillNameFromPath(path: string): string {
  return basename(path) === "SKILL.md" ? basename(dirname(path)) : basename(path, ".md");
}

export interface CartridgeEntry {
  category: CartridgeCategory;
  kind?: CartridgeKind;
  name: string;
  path: string;
  content: string;
  scope: CartridgeScope;
  guides?: string[];
  rules?: string[];
  /** Declared activation per skill name; a skill not listed here is `inline`. */
  skillActivation?: Record<string, SkillActivationMode>;
  /** @deprecated Use guides/rules instead. Legacy fallback — treated as guides. */
  skills?: string[];
  requires?: string[];
  conflicts?: string[];
  priority?: number;
  persona?: string;
  retrieval?: RetrievalPolicy;
  triggers?: { task?: string[]; mode?: string[] };
  budgetTokens?: number;
  memory?: CartridgeMemoryPolicy;
}

export interface CartridgeRegistryOptions {
  projectRoot: string;
  /** Global root — defaults to ~/.anima */
  globalRoot?: string;
  /** Colony-wide root — defaults to ~/agora */
  colonyRoot?: string;
  /**
   * Whether the project root is a workspace the operator trusts. A declared skill
   * under `<projectRoot>/skills/` is untrusted input: when this is false it is
   * skipped entirely rather than inlined or offered in the catalog. The global and
   * colony roots are the operator's own and stay readable either way. Defaults to
   * true, because the project root is normally the agent's own repository; a
   * caller that runs in a fresh untrusted checkout passes false.
   */
  trustedWorkspace?: boolean;
}

export class CartridgeRegistry {
  private readonly projectRoot: string;
  private readonly globalRoot: string;
  private readonly colonyRoot: string;
  private readonly trustedWorkspace: boolean;

  constructor(optionsOrRoot: CartridgeRegistryOptions | string) {
    if (typeof optionsOrRoot === "string") {
      this.projectRoot = optionsOrRoot;
    } else {
      this.projectRoot = optionsOrRoot.projectRoot;
    }
    const globalRoot = typeof optionsOrRoot === "object" ? optionsOrRoot.globalRoot : undefined;
    this.globalRoot = globalRoot ?? join(homedir(), ".anima");
    const colonyRoot = typeof optionsOrRoot === "object" ? optionsOrRoot.colonyRoot : undefined;
    this.colonyRoot = colonyRoot ?? join(homedir(), "agora");
    const trusted = typeof optionsOrRoot === "object" ? optionsOrRoot.trustedWorkspace : undefined;
    this.trustedWorkspace = trusted !== false;
  }

  // mtime-keyed caches to avoid re-reading disk every turn
  private readonly entryCache = new Map<string, { mtime: number; entry: CartridgeEntry | null }>();
  private readonly skillCache = new Map<string, { mtime: number; content: string | null }>();
  /** mtime-keyed copy of a resolved skill file so expand() re-reads only when it changes. */
  private readonly resolvedSkillCache = new Map<string, { mtime: number; skill: ResolvedSkill }>();

  async list(agentName: string, scopes?: CartridgeScope[]): Promise<CartridgeEntry[]> {
    const seen = new Map<string, CartridgeEntry>(); // key = name+category, higher priority wins

    const addAll = (newEntries: CartridgeEntry[]) => {
      for (const e of newEntries) {
        seen.set(`${e.name}:${e.category}`, e); // later calls (higher priority) overwrite
      }
    };

    // 0. Colony tier (lowest priority)
    addAll(await this.scanTier(this.colonyRoot, null, scopes));

    // 1. Global tier
    addAll(await this.scanTier(this.globalRoot, null, scopes));

    // 2. Project tier
    addAll(await this.scanTier(this.projectRoot, null, scopes));

    // 3. Agent-specific (highest priority)
    if (!scopes || scopes.includes("agent")) {
      const agentDir = join(this.projectRoot, "rooms", agentName, "cartridges");
      addAll(await this.scanDir(agentDir, "agent"));
    }

    return [...seen.values()];
  }

  async resolve(agentName: string, category: CartridgeCategory, name: string): Promise<CartridgeEntry | null> {
    const entries = await this.list(agentName);
    return entries.find(e => e.category === category && e.name === name) ?? null;
  }

  /** Expand a cartridge: referenced skills before the cartridge body.
   *  Guides (or legacy skills) come first, then rules, then persona, then body.
   *
   *  A guide declared `activation: on-demand` becomes a catalog line (name and
   *  description) instead of its body, and only when a stored eval result for the
   *  same description and the turn's model passes. Everything else — a plain
   *  string declaration, `activation: inline`, a rule, or an on-demand
   *  declaration the gate declined — is inlined exactly as before. */
  async expand(entry: CartridgeEntry, options: ExpandOptions = {}): Promise<string> {
    const hasGuides = entry.guides?.length;
    const hasRules = entry.rules?.length;
    const hasLegacySkills = entry.skills?.length;
    const hasPersona = entry.persona;

    if (!hasGuides && !hasRules && !hasLegacySkills && !hasPersona) return entry.content;

    const parts: string[] = [];

    // Guides (generation-time content). The first served catalog line is preceded
    // by a header that says how to load a body: a bare `- name: description` list
    // leaves the agent no instruction to call the activation tool (#685 review).
    const guideNames = entry.guides ?? [];
    let catalogHeaderAdded = false;
    for (const skillName of guideNames) {
      const part = await this.skillPart(entry, skillName, "guide", options);
      if (part) {
        if (part.onDemand && !catalogHeaderAdded) {
          catalogHeaderAdded = true;
          parts.push(SKILL_CATALOG_HEADER);
        }
        parts.push(part.text);
      } else {
        console.warn(`[cartridge] ${entry.name}: guide "${skillName}" not found — skipped`);
      }
    }

    // Legacy skills fallback — treated as guides (design decision D5)
    if (!entry.guides?.length && entry.skills?.length) {
      for (const skillName of entry.skills) {
        const content = await this.readSkill(skillName);
        if (content) {
          parts.push(content);
        } else {
          console.warn(`[cartridge] ${entry.name}: skill "${skillName}" not found — skipped`);
        }
      }
    }

    // Rules (review-time content) — always inlined: they are the safety and
    // publication rules an agent must have on every turn.
    if (entry.rules?.length) {
      for (const skillName of entry.rules) {
        const part = await this.skillPart(entry, skillName, "rule", options);
        if (part) {
          parts.push(part.text);
        } else {
          console.warn(`[cartridge] ${entry.name}: rule "${skillName}" not found — skipped`);
        }
      }
    }

    // Persona block
    if (hasPersona) {
      parts.push(entry.persona!);
    }

    parts.push(entry.content);
    return parts.join("\n\n---\n\n");
  }

  /**
   * One declared skill as prompt text: its body, or a catalog line when the
   * declaration is `on-demand` and the gate allows it. `onDemand` tells the
   * expansion to emit the catalog header once. `null` means the skill file was
   * not found. A rule is never served on-demand — review-time knowledge
   * (safety and publication rules) must stay in the prompt whatever an eval says.
   */
  private async skillPart(
    entry: CartridgeEntry,
    skillName: string,
    role: "guide" | "rule",
    options: ExpandOptions,
  ): Promise<{ text: string; onDemand: boolean } | null> {
    const found = await this.resolveSkill(skillName);
    if (!found) return null;
    const declared = entry.skillActivation?.[skillName] ?? "inline";
    if (declared !== "on-demand") return { text: found.body, onDemand: false };
    if (role === "rule") {
      console.warn(declineMessage(skillName, "a rule is always inlined"));
      return { text: found.body, onDemand: false };
    }
    if (!options.catalog) {
      console.warn(declineMessage(skillName, "the turn offers no activation tool"));
      return { text: found.body, onDemand: false };
    }
    const stored = await readSkillEval(found.path);
    const decision = evalAllowsOnDemand(stored, options.model, found.description, options.provider);
    if (!decision.allowed) {
      console.warn(declineMessage(skillName, decision.reason ?? "no passing stored eval"));
      return { text: found.body, onDemand: false };
    }
    // The catalog line and the activation it answers carry the skill's own name, not
    // the declaration key: a directory skill may declare no frontmatter name.
    options.catalog.add({ name: found.name, description: found.description, body: found.body });
    return { text: `- ${found.name}: ${found.description}`, onDemand: true };
  }

  /**
   * A skill file's path, description and body, from the same roots `readSkill`
   * searches. Both forms are recognized: a flat `skills/<name>.md` and an Agent
   * Skills directory `skills/<name>/SKILL.md`.
   */
  private async resolveSkill(name: string): Promise<ResolvedSkill | null> {
    if (!isSafeSkillName(name)) return null;
    // Roots in documented precedence order. The project root is a workspace the
    // operator may not trust: a declared skill is untrusted input, so an untrusted
    // check skips it entirely rather than inlining it or offering it on demand.
    // The global and colony roots are the operator's own, so they always load.
    const roots = this.trustedWorkspace
      ? [this.projectRoot, this.globalRoot, this.colonyRoot]
      : [this.globalRoot, this.colonyRoot];
    // Flat file before directory within one root, so a project directory skill
    // overrides a colony flat file of the same name (documented precedence).
    for (const root of roots) {
      for (const path of [join(root, "skills", `${name}.md`), join(root, "skills", name, "SKILL.md")]) {
        if (!existsSync(path)) continue;
        try {
          const mtime = (await stat(path)).mtimeMs;
          const cached = this.resolvedSkillCache.get(path);
          if (cached && cached.mtime === mtime) return cached.skill;
          const raw = await readFile(path, "utf8");
          const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
          if (!match) continue;
          const frontmatter = (yaml.load(match[1]) ?? {}) as Record<string, unknown>;
          const skill: ResolvedSkill = {
            path,
            name: typeof frontmatter.name === "string" && frontmatter.name !== ""
              ? frontmatter.name
              : skillNameFromPath(path),
            description: typeof frontmatter.description === "string" ? frontmatter.description : "",
            body: match[2].trim(),
          };
          this.resolvedSkillCache.set(path, { mtime, skill });
          return skill;
        } catch { /* try the next candidate */ }
      }
    }
    return null;
  }

  /** The token cost of the cartridge as the turn will actually see it. Passing the
   *  turn's model and catalog lets a passed on-demand skill count as its catalog line
   *  instead of its body, so the budget gate never refuses a turn the skill was
   *  measured for. */
  async budgetCheck(
    entry: CartridgeEntry,
    options: ExpandOptions = {},
  ): Promise<{ over: boolean; estimate: number; budget: number }> {
    const expanded = await this.expand(entry, options);
    const estimate = estimateTokens(expanded);
    const budget = entry.budgetTokens ?? 5000;
    return { over: estimate > budget, estimate, budget };
  }

  /** Read a skill file from the skills/ directories (project, global, colony).
   *  Returns content after the YAML frontmatter, or null if not found/unreadable. */
  async readSkill(name: string): Promise<string | null> {
    if (!isSafeSkillName(name)) return null;
    // Search project first, then global, then colony; the project root only when trusted.
    for (const root of this.trustedWorkspace
      ? [this.projectRoot, this.globalRoot, this.colonyRoot]
      : [this.globalRoot, this.colonyRoot]) {
      const path = join(root, "skills", `${name}.md`);
      if (!existsSync(path)) continue;
      try {
        const mtime = (await stat(path)).mtimeMs;
        const cached = this.skillCache.get(path);
        if (cached && cached.mtime === mtime) {
          return cached.content;
        }
        const raw = await readFile(path, "utf8");
        const match = raw.match(/^---\n[\s\S]*?\n---\n([\s\S]*)$/);
        const content = match ? match[1].trim() : null;
        this.skillCache.set(path, { mtime, content });
        return content;
      } catch { /* ignore */ }
    }
    return null;
  }

  private async scanTier(root: string, _agentName: string | null, scopes?: CartridgeScope[]): Promise<CartridgeEntry[]> {
    const entries: CartridgeEntry[] = [];

    const dirs: Array<[string, CartridgeScope]> = [
      [join(root, "cartridges", "shared"), "shared"],
      [join(root, "cartridges", "pluggable"), "pluggable"],
      [join(root, "cartridges", "dynamic"), "pluggable"],  // legacy
    ];

    for (const [dir, scope] of dirs) {
      if (scopes && !scopes.includes(scope)) continue;
      entries.push(...await this.scanDir(dir, scope));
    }

    return entries;
  }

  private async scanDir(dir: string, scope: CartridgeScope): Promise<CartridgeEntry[]> {
    if (!existsSync(dir)) return [];
    try {
      const files = await readdir(dir);
      const results: CartridgeEntry[] = [];
      for (const file of files) {
        if (!file.endsWith(".md")) continue;
        const path = join(dir, file);
        const mtime = (await stat(path)).mtimeMs;
        const cached = this.entryCache.get(path);
        if (cached && cached.mtime === mtime) {
          if (cached.entry) results.push(cached.entry);
          continue;
        }
        const entry = await this.parseFile(path, scope);
        this.entryCache.set(path, { mtime, entry });
        if (entry) results.push(entry);
      }
      return results;
    } catch {
      return [];
    }
  }

  private async parseFile(path: string, scope: CartridgeScope): Promise<CartridgeEntry | null> {
    try {
      const raw = await readFile(path, "utf8");
      const match = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
      if (!match) return null;

      const frontmatter = yaml.load(match[1]) as Record<string, unknown>;
      if (!frontmatter || typeof frontmatter.category !== "string" || typeof frontmatter.name !== "string") {
        console.warn(`[cartridge] ${path}: missing required frontmatter (category/name) — skipped`);
        return null;
      }

      const category = frontmatter.category;
      if (!CARTRIDGE_CATEGORIES.includes(category as CartridgeCategory)) {
        console.warn(`[cartridge] ${path}: invalid category "${category}" — skipped`);
        return null;
      }

      let kind: CartridgeKind | undefined;
      if (typeof frontmatter.kind === "string") {
        if (CARTRIDGE_KINDS.includes(frontmatter.kind as CartridgeKind)) {
          kind = frontmatter.kind as CartridgeKind;
        } else {
          console.warn(`[cartridge] ${path}: invalid kind "${frontmatter.kind}" — skipped`);
          return null;
        }
      }
      const declaredGuides = parseSkillDeclarations(frontmatter.guides, `${path}: guides`);
      // An absent key stays absent; a declared empty list stays an empty list.
      const guides = frontmatter.guides === undefined ? undefined : declaredGuides.names;
      const declaredRules = parseSkillDeclarations(frontmatter.rules, `${path}: rules`);
      const rules = frontmatter.rules === undefined ? undefined : declaredRules.names;
      const skillActivation = { ...declaredGuides.activation, ...declaredRules.activation };
      const skills = Array.isArray(frontmatter.skills) ? (frontmatter.skills as string[]) : undefined;
      const requires = Array.isArray(frontmatter.requires) ? (frontmatter.requires as string[]) : undefined;
      const conflicts = Array.isArray(frontmatter.conflicts) ? (frontmatter.conflicts as string[]) : undefined;
      const priority = typeof frontmatter.priority === "number" ? frontmatter.priority : undefined;
      const persona = typeof frontmatter.persona === "string" ? frontmatter.persona : undefined;
      const rawRetrieval = frontmatter.retrieval as Record<string, unknown> | undefined;
      const rawSubstrateScopes = rawRetrieval?.substrate_scopes;
      if (rawSubstrateScopes !== undefined && (
        !Array.isArray(rawSubstrateScopes)
        || !rawSubstrateScopes.every((scope): scope is string => typeof scope === "string" && isCanonicalSubstrateScope(scope))
      )) {
        console.warn(`[cartridge] ${path}: invalid retrieval.substrate_scopes — skipped`);
        return null;
      }
      const retrieval = rawRetrieval && (Array.isArray(rawRetrieval.scopes) || Array.isArray(rawSubstrateScopes)) ? {
        scopes: Array.isArray(rawRetrieval.scopes) ? rawRetrieval.scopes as MemoryScope[] : undefined,
        substrate_scopes: Array.isArray(rawSubstrateScopes)
          ? rawSubstrateScopes as CanonicalSubstrateScope[]
          : undefined,
        top_k: typeof rawRetrieval.top_k === "number" ? rawRetrieval.top_k : undefined,
        max_tokens: typeof rawRetrieval.max_tokens === "number" ? rawRetrieval.max_tokens : undefined,
        require_evidence: typeof rawRetrieval.require_evidence === "boolean" ? rawRetrieval.require_evidence : undefined,
        allow_unverified_fallback: typeof rawRetrieval.allow_unverified_fallback === "boolean" ? rawRetrieval.allow_unverified_fallback : undefined,
      } : undefined;
      const rawTriggers = frontmatter.triggers as Record<string, unknown> | undefined;
      const triggers = rawTriggers ? {
        task: Array.isArray(rawTriggers.task) ? rawTriggers.task as string[] : undefined,
        mode: Array.isArray(rawTriggers.mode) ? rawTriggers.mode as string[] : undefined,
      } : undefined;
      const budgetTokens = typeof frontmatter.budget_tokens === "number" ? frontmatter.budget_tokens : undefined;
      const rawMemory = frontmatter.memory as Record<string, unknown> | undefined;
      const memory = rawMemory && Array.isArray(rawMemory.write_scopes)
        ? { writeScopes: rawMemory.write_scopes as MemoryScope[] }
        : undefined;

      return {
        category: category as CartridgeCategory,
        kind,
        name: frontmatter.name as string,
        path,
        content: match[2].trim(),
        scope,
        guides,
        rules,
        skillActivation: Object.keys(skillActivation).length > 0 ? skillActivation : undefined,
        skills,
        requires,
        conflicts,
        priority,
        persona,
        retrieval,
        triggers,
        budgetTokens,
        memory,
      };
    } catch {
      return null;
    }
  }
}

/**
 * Parse a `guides`/`rules` list, which accepts both a plain skill name and a
 * mapping with an `activation`. A malformed entry is reported and dropped, and an
 * unknown `activation` falls back to `inline`: a declaration error must never
 * drop the cartridge's own content from the prompt.
 */
function parseSkillDeclarations(
  value: unknown,
  where: string,
): { names: string[]; activation: Record<string, SkillActivationMode> } {
  const names: string[] = [];
  const activation: Record<string, SkillActivationMode> = {};
  if (value === undefined || value === null) return { names, activation };
  if (!Array.isArray(value)) {
    console.warn(`[cartridge] ${where}: expected a list — ignored`);
    return { names, activation };
  }
  for (const item of value) {
    if (typeof item === "string") {
      names.push(item);
      continue;
    }
    if (item && typeof item === "object" && typeof (item as Record<string, unknown>).name === "string") {
      const record = item as Record<string, unknown>;
      const name = record.name as string;
      const mode = record.activation;
      names.push(name);
      if (mode === undefined) continue;
      if (!SKILL_ACTIVATION_MODES.includes(mode as SkillActivationMode)) {
        console.warn(`[cartridge] ${where}: "${name}" has invalid activation "${String(mode)}" — inlined`);
        continue;
      }
      if (mode === "on-demand") activation[name] = "on-demand";
      continue;
    }
    console.warn(`[cartridge] ${where}: each entry must be a skill name — ignored`);
  }
  return { names, activation };
}

/**
 * Whether a declared skill name is a bare name inside the skills directory. A name is
 * untrusted frontmatter, so anything that could step out of `skills/` — a path
 * separator, a `..` segment or an absolute path — is refused rather than resolved.
 */
export function isSafeSkillName(name: string): boolean {
  if (!name || isAbsolute(name)) return false;
  // A separator or a `..` segment can step out of the skills directory, so a name
  // must be a bare file stem.
  return !name.includes("/") && !name.includes("\\") && !name.includes("..");
}

export const LOCKED_WRITE_SCOPES: readonly string[] = ["identity", "private", "heartwood"];

export function validateEntry(entry: CartridgeEntry): string[] {
  const errors: string[] = [];
  const locked = entry.memory?.writeScopes.filter((s) => LOCKED_WRITE_SCOPES.includes(s)) ?? [];
  if (locked.length > 0) {
    errors.push(`declares locked write scopes: ${locked.join(", ")}`);
  }
  return errors;
}
