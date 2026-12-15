import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CartridgeRegistry } from "../../src/cartridge/registry";
import { hashDescription } from "../../src/skills/eval";
import { evalResultKey, recordSkillEval, skillEvalPath, type StoredSkillEval } from "../../src/skills/eval-store";
import { createSkillCatalogBuilder, type SkillCatalogBuilder } from "../../src/skills/activation";

const DESCRIPTION = "Query long-term memory before answering a question about past decisions.";

async function setup(frontmatter: string, activationDeclaration: string): Promise<{ root: string; registry: CartridgeRegistry }> {
  const root = await mkdtemp(join(tmpdir(), "skill-on-demand-"));
  const skills = join(root, "skills");
  const shared = join(root, "cartridges", "shared");
  await mkdir(skills, { recursive: true });
  await mkdir(shared, { recursive: true });
  await writeFile(
    join(skills, "recall-history.md"),
    `---\ntype: skill\ncategory: craft\nname: recall-history\ndescription: ${DESCRIPTION}\n---\n\nRECALL SKILL BODY\n`,
  );
  await writeFile(
    join(shared, "programming.md"),
    `---\ncategory: craft\nkind: role\nname: programming\n${activationDeclaration}---\n\n# Programming\n`,
  );
  return {
    root,
    registry: new CartridgeRegistry({ projectRoot: root, globalRoot: "/nonexistent", colonyRoot: "/nonexistent" }),
  };
}

/** Write a stored eval result next to the skill, as an eval run followed by `recordSkillEval` would. */
async function storeResult(root: string, model: string, passed: boolean, description = DESCRIPTION): Promise<void> {
  const stored: StoredSkillEval = {
    version: 1,
    results: {
      [model]: { description_hash: hashDescription(description), passed, evaluated_at: "2026-11-26T00:00:00.000Z" },
    },
  };
  await writeFile(skillEvalPath(join(root, "skills", "recall-history.md")), `${JSON.stringify(stored, null, 2)}\n`);
}

async function expand(
  registry: CartridgeRegistry,
  model?: string,
  catalog: SkillCatalogBuilder | undefined = createSkillCatalogBuilder(),
  provider?: string,
): Promise<{ text: string; warnings: string[] }> {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (message: unknown) => { warnings.push(String(message)); };
  try {
    // The registry parses (and warns about) declarations at list time; the gate
    // warns at expand time, so both run under the capture.
    const entry = (await registry.list("tester")).find((e) => e.name === "programming")!;
    return { text: await registry.expand(entry, { model, provider, catalog }), warnings };
  } finally {
    console.warn = original;
  }
}

describe("a declared skill defaults to inline", () => {
  test("a plain string declaration inlines the skill body", async () => {
    const { registry } = await setup("", "guides: [recall-history]\n");
    const { text, warnings } = await expand(registry, "model-a");

    expect(text).toContain("RECALL SKILL BODY");
    expect(warnings).toEqual([]);
  });

  test("an explicit inline declaration inlines the skill body", async () => {
    const { registry } = await setup("", "guides:\n  - name: recall-history\n    activation: inline\n");
    const { text } = await expand(registry, "model-a");

    expect(text).toContain("RECALL SKILL BODY");
  });
});

describe("on-demand takes effect only with a passing stored eval", () => {
  test("a declared on-demand skill without a stored eval stays inlined, with a warning naming it", async () => {
    const { registry } = await setup("", "guides:\n  - name: recall-history\n    activation: on-demand\n");
    const { text, warnings } = await expand(registry, "model-a");

    expect(text).toContain("RECALL SKILL BODY");
    expect(warnings.some((warning) => warning.includes("recall-history"))).toBe(true);
  });

  test("a failing stored eval keeps the skill inlined", async () => {
    const { root, registry } = await setup("", "guides:\n  - name: recall-history\n    activation: on-demand\n");
    await storeResult(root, "model-a", false);
    const { text, warnings } = await expand(registry, "model-a");

    expect(text).toContain("RECALL SKILL BODY");
    expect(warnings.some((warning) => warning.includes("recall-history"))).toBe(true);
  });

  test("a passing stored eval for the same description and model swaps the body for a catalog entry", async () => {
    const { root, registry } = await setup("", "guides:\n  - name: recall-history\n    activation: on-demand\n");
    await storeResult(root, "model-a", true);
    const { text, warnings } = await expand(registry, "model-a");

    expect(text).not.toContain("RECALL SKILL BODY");
    expect(text).toContain("recall-history");
    expect(text).toContain(DESCRIPTION);
    expect(warnings).toEqual([]);
  });

  test("a served catalog line is preceded by a header that names the activation tool", async () => {
    const { root, registry } = await setup("", "guides:\n  - name: recall-history\n    activation: on-demand\n");
    await storeResult(root, "model-a", true);
    const { text } = await expand(registry, "model-a");

    // A bare `- name: description` list tells the agent nothing; the header says
    // which tool loads the body, so on-demand is reachable rather than inert.
    expect(text).toMatch(/loaded on demand/i);
    expect(text).toContain("activate_skill");
  });

  test("an inlined skill gets no catalog header", async () => {
    const { registry } = await setup("", "guides: [recall-history]\n");
    const { text } = await expand(registry, "model-a");

    expect(text).not.toContain("activate_skill");
    expect(text).not.toMatch(/loaded on demand/i);
  });

  test("a stored eval for another model does not carry over", async () => {
    const { root, registry } = await setup("", "guides:\n  - name: recall-history\n    activation: on-demand\n");
    await storeResult(root, "model-b", true);
    const { text, warnings } = await expand(registry, "model-a");

    expect(text).toContain("RECALL SKILL BODY");
    expect(warnings.some((warning) => warning.includes("recall-history"))).toBe(true);
  });

  test("a changed description invalidates the stored result", async () => {
    const { root, registry } = await setup("", "guides:\n  - name: recall-history\n    activation: on-demand\n");
    await storeResult(root, "model-a", true, "An older description of the same skill.");
    const { text, warnings } = await expand(registry, "model-a");

    expect(text).toContain("RECALL SKILL BODY");
    expect(warnings.some((warning) => warning.includes("recall-history"))).toBe(true);
  });

  test("a passing result with no model to check against keeps the skill inlined", async () => {
    const { root, registry } = await setup("", "guides:\n  - name: recall-history\n    activation: on-demand\n");
    await storeResult(root, "model-a", true);
    const { text } = await expand(registry);

    expect(text).toContain("RECALL SKILL BODY");
  });
});

describe("knowledge an agent must always have is never on-demand", () => {
  test("a rule declared on-demand stays inlined even with a passing stored eval", async () => {
    const { root, registry } = await setup("", "rules:\n  - name: recall-history\n    activation: on-demand\n");
    await storeResult(root, "model-a", true);
    const { text, warnings } = await expand(registry, "model-a");

    expect(text).toContain("RECALL SKILL BODY");
    expect(warnings.some((warning) => warning.includes("recall-history"))).toBe(true);
  });
});

describe("a malformed declaration never drops the cartridge", () => {
  test("an unknown activation mode is inlined with a warning", async () => {
    const { registry } = await setup("", "guides:\n  - name: recall-history\n    activation: sometimes\n");
    const { text, warnings } = await expand(registry, "model-a");

    expect(text).toContain("RECALL SKILL BODY");
    expect(warnings.some((warning) => warning.includes("sometimes"))).toBe(true);
  });

  test("a non-list guides value keeps the cartridge body and warns", async () => {
    const { registry } = await setup("", "guides: recall-history\n");
    const { text } = await expand(registry, "model-a");

    expect(text).toContain("# Programming");
  });
});

describe("a malformed stored result fails closed", () => {
  test("a non-boolean passed keeps the skill inlined", async () => {
    const { root, registry } = await setup("", "guides:\n  - name: recall-history\n    activation: on-demand\n");
    await writeFile(
      skillEvalPath(join(root, "skills", "recall-history.md")),
      JSON.stringify({
        version: 1,
        results: { "model-a": { description_hash: hashDescription(DESCRIPTION), passed: "yes", evaluated_at: "2026-11-26T00:00:00.000Z" } },
      }),
    );
    const { text, warnings } = await expand(registry, "model-a");

    expect(text).toContain("RECALL SKILL BODY");
    expect(warnings.some((warning) => warning.includes("recall-history"))).toBe(true);
  });

  test("a missing description hash keeps the skill inlined", async () => {
    const { root, registry } = await setup("", "guides:\n  - name: recall-history\n    activation: on-demand\n");
    await writeFile(
      skillEvalPath(join(root, "skills", "recall-history.md")),
      JSON.stringify({ version: 1, results: { "model-a": { passed: true, evaluated_at: "2026-11-26T00:00:00.000Z" } } }),
    );
    const { text } = await expand(registry, "model-a");

    expect(text).toContain("RECALL SKILL BODY");
  });

  test("a result for another provider with the same model name does not carry over", async () => {
    const { root, registry } = await setup("", "guides:\n  - name: recall-history\n    activation: on-demand\n");
    const stored: StoredSkillEval = {
      version: 1,
      results: { [evalResultKey("model-a", "other")]: { description_hash: hashDescription(DESCRIPTION), passed: true, evaluated_at: "2026-11-26T00:00:00.000Z" } },
    };
    await writeFile(skillEvalPath(join(root, "skills", "recall-history.md")), `${JSON.stringify(stored)}\n`);
    const { text, warnings } = await expand(registry, "model-a", createSkillCatalogBuilder(), "mine");

    expect(text).toContain("RECALL SKILL BODY");
    expect(warnings.some((warning) => warning.includes("recall-history"))).toBe(true);
  });
});

describe("recording an eval result", () => {
  test("recordSkillEval stores the result keyed by model, next to the skill", async () => {
    const { root } = await setup("", "guides: [recall-history]\n");
    const skillPath = join(root, "skills", "recall-history.md");

    await recordSkillEval(skillPath, "model-a", {
      description_hash: hashDescription(DESCRIPTION),
      passed: true,
      evaluated_at: "2026-11-26T00:00:00.000Z",
    });
    await recordSkillEval(skillPath, "model-b", {
      description_hash: hashDescription(DESCRIPTION),
      passed: false,
      evaluated_at: "2026-11-26T00:00:00.000Z",
    });

    const stored = JSON.parse(await Bun.file(skillEvalPath(skillPath)).text()) as StoredSkillEval;
    expect(Object.keys(stored.results)).toEqual(["model-a", "model-b"]);
    expect(stored.results["model-a"]!.passed).toBe(true);
    expect(stored.results["model-b"]!.passed).toBe(false);
  });
});

describe("a declared skill name cannot escape the skills directory", () => {
  test("a traversal-shaped name is never resolved, and the skill is skipped with a warning", async () => {
    const root = await mkdtemp(join(tmpdir(), "skill-traversal-"));
    await mkdir(join(root, "skills"), { recursive: true });
    await mkdir(join(root, "cartridges", "shared"), { recursive: true });
    // A file just outside skills/ that a `../` name would reach.
    await writeFile(join(root, "secret.md"), "---\ndescription: not a skill\n---\n\nOUTSIDE SECRET\n");
    await writeFile(
      join(root, "cartridges", "shared", "programming.md"),
      `---\ncategory: craft\nkind: role\nname: programming\nguides:\n  - ../secret\n---\n\n# Programming\n`,
    );
    const registry = new CartridgeRegistry({ projectRoot: root, globalRoot: "/nonexistent", colonyRoot: "/nonexistent" });
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (message: unknown) => { warnings.push(String(message)); };
    let text: string;
    try {
      const entry = (await registry.list("tester")).find((e) => e.name === "programming")!;
      text = await registry.expand(entry, { model: "model-a" });
      // The legacy/read path is guarded too.
      expect(await registry.readSkill("../secret")).toBeNull();
    } finally {
      console.warn = original;
    }

    expect(text).not.toContain("OUTSIDE SECRET");
    expect(text).toContain("# Programming");
    expect(warnings.some((warning) => warning.includes("../secret"))).toBe(true);
  });

  test("an absolute path is not resolved as a skill name", async () => {
    const root = await mkdtemp(join(tmpdir(), "skill-absolute-"));
    await mkdir(join(root, "skills"), { recursive: true });
    await mkdir(join(root, "cartridges", "shared"), { recursive: true });
    await writeFile(
      join(root, "cartridges", "shared", "programming.md"),
      `---\ncategory: craft\nkind: role\nname: programming\nguides: ["/etc/passwd"]\n---\n\n# Programming\n`,
    );
    const registry = new CartridgeRegistry({ projectRoot: root, globalRoot: "/nonexistent", colonyRoot: "/nonexistent" });
    const original = console.warn;
    console.warn = () => {};
    let text: string;
    try {
      const entry = (await registry.list("tester")).find((e) => e.name === "programming")!;
      text = await registry.expand(entry, { model: "model-a" });
      expect(await registry.readSkill("/etc/passwd")).toBeNull();
    } finally {
      console.warn = original;
    }

    expect(text).not.toContain("root:");
    expect(text).toContain("# Programming");
  });
});

describe("the budget gate sees what the turn will actually serve", () => {
  test("a passing on-demand skill is costed as its catalog line, not its body", async () => {
    const { root, registry } = await setup("", "budget_tokens: 200\nguides:\n  - name: recall-history\n    activation: on-demand\n");
    // A body far over the cartridge's whole budget; the catalog line is not.
    await writeFile(
      join(root, "skills", "recall-history.md"),
      `---\ntype: skill\ncategory: craft\nname: recall-history\ndescription: ${DESCRIPTION}\n---\n\n${"x".repeat(4000)}\n`,
    );
    await storeResult(root, "model-a", true);

    const entry = (await registry.list("tester")).find((e) => e.name === "programming")!;
    const inlined = await registry.budgetCheck(entry);
    const served = await registry.budgetCheck(entry, { model: "model-a", catalog: createSkillCatalogBuilder() });

    expect(inlined.over).toBe(true);
    expect(served.over).toBe(false);
  });
});
