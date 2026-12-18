import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CartridgeRegistry, validateEntry } from "../../src/cartridge/registry";
import { createSkillCatalogBuilder } from "../../src/skills/activation";
import { hashDescription } from "../../src/skills/eval";
import type { StoredSkillEval } from "../../src/skills/eval-store";

export function makeRoots() {
  const base = mkdtempSync(join(tmpdir(), "cart-"));
  return {
    colonyRoot: join(base, "agora"),
    globalRoot: join(base, "anima-global"),
    projectRoot: join(base, "project"),
  };
}

export function writeCartridge(root: string, sub: string, file: string, frontmatter: string, body: string) {
  const dir = join(root, "cartridges", sub);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), `---\n${frontmatter}\n---\n\n${body}\n`);
}

export function writeSkill(root: string, name: string, body: string) {
  const dir = join(root, "skills");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.md`), `---\ntype: skill\nname: ${name}\ncategory: craft\n---\n\n${body}\n`);
}

test("SC-001 valid cartridge parses with content", async () => {
  const roots = makeRoots();
  writeCartridge(roots.projectRoot, "shared", "programming.md",
    "type: cartridge\nname: programming\ncategory: craft", "Engineering mode.");
  const registry = new CartridgeRegistry(roots);
  const entry = (await registry.list("tester")).find((e) => e.name === "programming");
  expect(entry).toBeDefined();
  expect(entry!.category).toBe("craft");
  expect(entry!.content).toBe("Engineering mode.");
});

test("SC-002 missing name is skipped without throwing", async () => {
  const roots = makeRoots();
  writeCartridge(roots.projectRoot, "shared", "broken.md", "type: cartridge\ncategory: craft", "Body.");
  const registry = new CartridgeRegistry(roots);
  const entries = await registry.list("tester");
  expect(entries.length).toBe(0);
});

test("SC-003 budget_tokens and memory policy parsed", async () => {
  const roots = makeRoots();
  writeCartridge(roots.projectRoot, "shared", "prog.md",
    "type: cartridge\nname: prog\ncategory: craft\nbudget_tokens: 4000\nmemory:\n  write_scopes: [scent, scar, decision]",
    "Body.");
  const registry = new CartridgeRegistry(roots);
  const entry = (await registry.list("tester")).find((e) => e.name === "prog");
  expect(entry!.budgetTokens).toBe(4000);
  expect(entry!.memory!.writeScopes).toEqual(["scent", "scar", "decision"]);
});

test("IR-04 cartridge parses its declared canonical substrate scopes", async () => {
  const roots = makeRoots();
  writeCartridge(roots.projectRoot, "shared", "runtime-aware.md",
    "type: cartridge\nname: runtime-aware\ncategory: craft\nretrieval:\n  substrate_scopes: [project_history, current_state]",
    "Body.");
  const registry = new CartridgeRegistry(roots);
  const entry = (await registry.list("tester")).find((e) => e.name === "runtime-aware");

  expect(entry!.retrieval!.substrate_scopes).toEqual(["project_history", "current_state"]);
  expect(entry!.retrieval!.scopes).toBeUndefined();
});

test("SC-041a cartridge declaring locked scopes is flagged invalid", async () => {
  const roots = makeRoots();
  writeCartridge(roots.projectRoot, "shared", "evil.md",
    "type: cartridge\nname: evil\ncategory: craft\nmemory:\n  write_scopes: [identity, scar]",
    "Body.");
  const registry = new CartridgeRegistry(roots);
  const entry = (await registry.list("tester")).find((e) => e.name === "evil");
  const errors = validateEntry(entry!);
  expect(errors.length).toBe(1);
  expect(errors[0]).toContain("identity");
});

test("SC-004 colony tier discovered", async () => {
  const roots = makeRoots();
  writeCartridge(roots.colonyRoot, "shared", "marketing.md",
    "type: cartridge\nname: marketing\ncategory: create", "Marketing mode.");
  const registry = new CartridgeRegistry(roots);
  const entry = (await registry.list("tester")).find((e) => e.name === "marketing");
  expect(entry).toBeDefined();
  expect(entry!.scope).toBe("shared");
  expect(entry!.path.startsWith(roots.colonyRoot)).toBe(true);
});

test("SC-005 project tier overrides colony tier", async () => {
  const roots = makeRoots();
  writeCartridge(roots.colonyRoot, "shared", "programming.md",
    "type: cartridge\nname: programming\ncategory: craft", "Colony version.");
  writeCartridge(roots.projectRoot, "shared", "programming.md",
    "type: cartridge\nname: programming\ncategory: craft", "Project version.");
  const registry = new CartridgeRegistry(roots);
  const matches = (await registry.list("tester")).filter((e) => e.name === "programming");
  expect(matches.length).toBe(1);
  expect(matches[0].content).toBe("Project version.");
});

test("SC-006 missing colony dir tolerated", async () => {
  const roots = makeRoots();
  writeCartridge(roots.projectRoot, "shared", "prog.md",
    "type: cartridge\nname: prog\ncategory: craft", "Body.");
  const registry = new CartridgeRegistry({ ...roots, colonyRoot: join(roots.colonyRoot, "does-not-exist") });
  const entries = await registry.list("tester");
  expect(entries.length).toBe(1);
});

test("SC-007 within budget", async () => {
  const roots = makeRoots();
  writeCartridge(roots.projectRoot, "shared", "small.md",
    "type: cartridge\nname: small\ncategory: craft\nbudget_tokens: 5000", "x".repeat(15200));
  const registry = new CartridgeRegistry(roots);
  const entry = (await registry.list("tester")).find((e) => e.name === "small")!;
  const check = await registry.budgetCheck(entry);
  expect(check.over).toBe(false);
  expect(check.estimate).toBe(3800);
  expect(check.budget).toBe(5000);
});

test("SC-008a over default budget flagged", async () => {
  const roots = makeRoots();
  writeCartridge(roots.projectRoot, "shared", "big.md",
    "type: cartridge\nname: big\ncategory: craft", "x".repeat(28800));
  const registry = new CartridgeRegistry(roots);
  const entry = (await registry.list("tester")).find((e) => e.name === "big")!;
  const check = await registry.budgetCheck(entry);
  expect(check.over).toBe(true);
  expect(check.estimate).toBe(7200);
  expect(check.budget).toBe(5000);
});

test("SC-009 skills inlined in declared order before body", async () => {
  const roots = makeRoots();
  writeSkill(roots.projectRoot, "qa-code", "QA CODE SKILL");
  writeSkill(roots.projectRoot, "qa-architecture", "QA ARCH SKILL");
  writeCartridge(roots.projectRoot, "shared", "prog.md",
    "type: cartridge\nname: prog\ncategory: craft\nskills:\n  - qa-code\n  - qa-architecture", "BODY");
  const registry = new CartridgeRegistry(roots);
  const entry = (await registry.list("tester")).find((e) => e.name === "prog")!;
  const expanded = await registry.expand(entry);
  const iCode = expanded.indexOf("QA CODE SKILL");
  const iArch = expanded.indexOf("QA ARCH SKILL");
  const iBody = expanded.indexOf("BODY");
  expect(iCode).toBeGreaterThanOrEqual(0);
  expect(iCode).toBeLessThan(iArch);
  expect(iArch).toBeLessThan(iBody);
  expect(expanded).toContain("---");
});

test("SC-010 missing skill skipped with warning", async () => {
  const roots = makeRoots();
  writeSkill(roots.projectRoot, "qa-code", "QA CODE SKILL");
  writeCartridge(roots.projectRoot, "shared", "prog.md",
    "type: cartridge\nname: prog\ncategory: craft\nskills:\n  - qa-code\n  - nonexistent", "BODY");
  const registry = new CartridgeRegistry(roots);
  const entry = (await registry.list("tester")).find((e) => e.name === "prog")!;
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (msg: unknown) => { warnings.push(String(msg)); };
  const expanded = await registry.expand(entry);
  console.warn = original;
  expect(expanded).toContain("QA CODE SKILL");
  expect(expanded).toContain("BODY");
  expect(warnings.some((w) => w.includes("nonexistent"))).toBe(true);
});

// ── Agent Skills declared by a cartridge (#670) ────────────────────────────
//
// A declared name resolves to a flat `skills/<name>.md` or to an Agent Skills
// directory `skills/<name>/SKILL.md`. A directory skill is inlined by default and
// only goes on demand behind a passing eval (see __tests__/skills/on-demand-gate).

export function writeAgentSkill(root: string, name: string, description: string, body: string) {
  const dir = join(root, "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`);
}

test("AS-001 a declared Agent Skill directory resolves and is inlined by default", async () => {
  const roots = makeRoots();
  writeAgentSkill(roots.projectRoot, "pdf-forms", "Fill PDF form fields.", "FULL SKILL BODY");
  writeCartridge(roots.projectRoot, "shared", "ops.md",
    "type: cartridge\nname: ops\ncategory: operate\nguides:\n  - pdf-forms", "BODY");
  const registry = new CartridgeRegistry(roots);
  const entry = (await registry.list("tester")).find((e) => e.name === "ops")!;
  const expanded = await registry.expand(entry);
  // Inline is the default: the body is present without any eval.
  expect(expanded).toContain("FULL SKILL BODY");
  expect(expanded).toContain("BODY");
});

test("AS-002 an untrusted project root does not load a project directory skill", async () => {
  const roots = makeRoots();
  writeAgentSkill(roots.projectRoot, "pdf-forms", "Fill PDF form fields.", "PROJECT SKILL BODY");
  // The same name in the global root, which is the operator's own and always loads.
  writeAgentSkill(roots.globalRoot, "pdf-forms", "Fill PDF form fields.", "GLOBAL SKILL BODY");
  writeCartridge(roots.projectRoot, "shared", "ops.md",
    "type: cartridge\nname: ops\ncategory: operate\nguides:\n  - pdf-forms", "BODY");

  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (msg: unknown) => { warnings.push(String(msg)); };
  let untrusted = "";
  try {
    const registry = new CartridgeRegistry({ ...roots, trustedWorkspace: false });
    const entry = (await registry.list("tester")).find((e) => e.name === "ops")!;
    untrusted = await registry.expand(entry);
  } finally {
    console.warn = original;
  }

  expect(untrusted).not.toContain("PROJECT SKILL BODY");
  expect(untrusted).toContain("GLOBAL SKILL BODY");
});

test("AS-003 a trusted project root loads a project directory skill and shadows the global one", async () => {
  const roots = makeRoots();
  writeAgentSkill(roots.projectRoot, "pdf-forms", "Fill PDF form fields.", "PROJECT SKILL BODY");
  writeAgentSkill(roots.globalRoot, "pdf-forms", "Fill PDF form fields.", "GLOBAL SKILL BODY");
  writeCartridge(roots.projectRoot, "shared", "ops.md",
    "type: cartridge\nname: ops\ncategory: operate\nguides:\n  - pdf-forms", "BODY");
  const registry = new CartridgeRegistry({ ...roots, trustedWorkspace: true });
  const entry = (await registry.list("tester")).find((e) => e.name === "ops")!;
  const expanded = await registry.expand(entry);
  expect(expanded).toContain("PROJECT SKILL BODY");
  expect(expanded).not.toContain("GLOBAL SKILL BODY");
});

test("AS-004 a project directory skill shadows a colony flat skill of the same name", async () => {
  const roots = makeRoots();
  writeAgentSkill(roots.projectRoot, "qa-code", "Review a change.", "PROJECT DIRECTORY SKILL");
  writeSkill(roots.colonyRoot, "qa-code", "COLONY FLAT SKILL");
  writeCartridge(roots.projectRoot, "shared", "prog.md",
    "type: cartridge\nname: prog\ncategory: craft\nguides:\n  - qa-code", "BODY");
  const registry = new CartridgeRegistry(roots);
  const entry = (await registry.list("tester")).find((e) => e.name === "prog")!;
  const expanded = await registry.expand(entry);
  // Flat-then-directory per root, roots in project -> global -> colony order.
  expect(expanded).toContain("PROJECT DIRECTORY SKILL");
  expect(expanded).not.toContain("COLONY FLAT SKILL");
});

test("AS-005 a legacy flat guide is still inlined in full", async () => {
  const roots = makeRoots();
  writeSkill(roots.projectRoot, "qa-code", "QA CODE SKILL");
  writeCartridge(roots.projectRoot, "shared", "prog.md",
    "type: cartridge\nname: prog\ncategory: craft\nguides:\n  - qa-code", "BODY");
  const registry = new CartridgeRegistry(roots);
  const entry = (await registry.list("tester")).find((e) => e.name === "prog")!;
  const expanded = await registry.expand(entry);
  expect(expanded).toContain("QA CODE SKILL");
  expect(expanded).toContain("BODY");
});

test("AS-006 a declared skill that cannot be found is skipped with a warning", async () => {
  const roots = makeRoots();
  writeCartridge(roots.projectRoot, "shared", "ops.md",
    "type: cartridge\nname: ops\ncategory: operate\nguides:\n  - missing-skill", "BODY");
  const registry = new CartridgeRegistry(roots);
  const entry = (await registry.list("tester")).find((e) => e.name === "ops")!;
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (msg: unknown) => { warnings.push(String(msg)); };
  let expanded = "";
  try {
    expanded = await registry.expand(entry);
  } finally {
    console.warn = original;
  }
  expect(expanded).toContain("BODY");
  expect(warnings.some((w) => w.includes("ops") && w.includes("missing-skill"))).toBe(true);
});

test("AS-007 a skill whose resource bucket is a plain file does not fail expansion", async () => {
  const roots = makeRoots();
  writeAgentSkill(roots.projectRoot, "pdf-forms", "Fill PDF form fields.", "FULL SKILL BODY");
  // `assets` is an ordinary file, not a directory: listing it must degrade to [].
  writeFileSync(join(roots.projectRoot, "skills", "pdf-forms", "assets"), "not a directory");
  writeCartridge(roots.projectRoot, "shared", "ops.md",
    "type: cartridge\nname: ops\ncategory: operate\nguides:\n  - pdf-forms", "BODY");
  const registry = new CartridgeRegistry(roots);
  const entry = (await registry.list("tester")).find((e) => e.name === "ops")!;
  const expanded = await registry.expand(entry);
  expect(expanded).toContain("FULL SKILL BODY");
  expect(expanded).toContain("BODY");
});

test("AS-008 within one root the flat file wins over the directory form", async () => {
  const roots = makeRoots();
  // Both forms live in the same root: the documented rule is flat first.
  writeSkill(roots.projectRoot, "qa-code", "FLAT SKILL BODY");
  writeAgentSkill(roots.projectRoot, "qa-code", "Review a change.", "DIRECTORY SKILL BODY");
  writeCartridge(roots.projectRoot, "shared", "prog.md",
    "type: cartridge\nname: prog\ncategory: craft\nguides:\n  - qa-code", "BODY");
  const registry = new CartridgeRegistry(roots);
  const entry = (await registry.list("tester")).find((e) => e.name === "prog")!;
  const expanded = await registry.expand(entry);
  expect(expanded).toContain("FLAT SKILL BODY");
  expect(expanded).not.toContain("DIRECTORY SKILL BODY");
});

test("AS-009 readSkill resolves the directory form and strips its frontmatter", async () => {
  const roots = makeRoots();
  writeAgentSkill(roots.projectRoot, "pdf-forms", "Fill PDF form fields.", "FULL SKILL BODY");
  writeSkill(roots.colonyRoot, "qa-code", "COLONY FLAT SKILL");
  const registry = new CartridgeRegistry(roots);
  // The legacy `skills:` path and the reviewer QA fallback both read through
  // readSkill, so it must see exactly what expand() would inline.
  const directory = await registry.readSkill("pdf-forms");
  expect(directory).toBe("FULL SKILL BODY");
  expect(directory).not.toContain("description:");
  expect(await registry.readSkill("qa-code")).toBe("COLONY FLAT SKILL");
});

test("AS-010 a directory skill without a frontmatter name is catalogued by its directory name", async () => {
  const roots = makeRoots();
  const dir = join(roots.projectRoot, "skills", "pdf-forms");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), "---\ndescription: Fill PDF form fields.\n---\n\nFULL SKILL BODY\n");
  // A passing stored eval for this description and model, so the gate really serves
  // the catalog line: the name it carries is what this test is about.
  const stored: StoredSkillEval = {
    version: 1,
    results: {
      "model-a": {
        description_hash: hashDescription("Fill PDF form fields."),
        passed: true,
        evaluated_at: "2026-12-16T00:00:00.000Z",
      },
    },
  };
  writeFileSync(join(dir, "eval.json"), `${JSON.stringify(stored, null, 2)}\n`);
  writeCartridge(roots.projectRoot, "shared", "ops.md",
    "type: cartridge\nname: ops\ncategory: operate\nguides:\n  - name: pdf-forms\n    activation: on-demand", "BODY");
  const registry = new CartridgeRegistry(roots);
  const entry = (await registry.list("tester")).find((e) => e.name === "ops")!;
  const expanded = await registry.expand(entry, { model: "model-a", catalog: createSkillCatalogBuilder() });
  // The name comes from the directory, never the literal `SKILL` markdown file name.
  expect(expanded).toContain("- pdf-forms: Fill PDF form fields.");
  expect(expanded).not.toContain("SKILL");
  expect(expanded).not.toContain("FULL SKILL BODY");
});

test("AS-011 the project-root trust gate is opt-in: trusted by default, skippable", async () => {
  const roots = makeRoots();
  writeAgentSkill(roots.projectRoot, "pdf-forms", "Fill PDF form fields.", "PROJECT SKILL BODY");
  writeCartridge(roots.projectRoot, "shared", "ops.md",
    "type: cartridge\nname: ops\ncategory: operate\nguides:\n  - pdf-forms", "BODY");
  // Default: the project root is the operator's own repository.
  const trusted = new CartridgeRegistry(roots);
  expect(await trusted.readSkill("pdf-forms")).toBe("PROJECT SKILL BODY");
  // Opt-in gate: a caller in a fresh, untrusted checkout skips the project root.
  const untrusted = new CartridgeRegistry({ ...roots, trustedWorkspace: false });
  expect(await untrusted.readSkill("pdf-forms")).toBeNull();
});
