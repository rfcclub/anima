import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CartridgeRegistry } from "../../src/cartridge/registry";
import { CartridgeLoader } from "../../src/cartridge/loader";
import { resolveExecutionPlan } from "../../src/cartridge/activation";
import { hashDescription } from "../../src/skills/eval";
import { createSkillCatalogBuilder } from "../../src/skills/activation";
import { evalResultKey, skillEvalPath, type StoredSkillEval } from "../../src/skills/eval-store";

const DESCRIPTION = "Query long-term memory before answering a question about past decisions.";

async function setup(): Promise<{ root: string; registry: CartridgeRegistry }> {
  const root = await mkdtemp(join(tmpdir(), "skill-plan-gate-"));
  const skills = join(root, "skills");
  const shared = join(root, "cartridges", "shared");
  await mkdir(skills, { recursive: true });
  await mkdir(shared, { recursive: true });
  await writeFile(
    join(skills, "recall-history.md"),
    `---\ntype: skill\nname: recall-history\ndescription: ${DESCRIPTION}\n---\n\nRECALL SKILL BODY\n`,
  );
  await writeFile(
    join(shared, "engineering.md"),
    `---\ncategory: craft\nkind: kernel\nname: engineering\nguides:\n  - name: recall-history\n    activation: on-demand\n---\n\n# Engineering\n`,
  );
  return {
    root,
    registry: new CartridgeRegistry({ projectRoot: root, globalRoot: "/nonexistent", colonyRoot: "/nonexistent" }),
  };
}

async function storePassing(root: string, model: string, provider?: string): Promise<void> {
  const stored: StoredSkillEval = {
    version: 1,
    results: { [evalResultKey(model, provider)]: { description_hash: hashDescription(DESCRIPTION), passed: true, evaluated_at: "2026-11-26T00:00:00.000Z" } },
  };
  await writeFile(skillEvalPath(join(root, "skills", "recall-history.md")), `${JSON.stringify(stored)}\n`);
}

function universalContent(plan: Awaited<ReturnType<typeof resolveExecutionPlan>>): string {
  return plan.universal.map((block) => block.content).join("\n");
}

describe("the session's model reaches the on-demand gate", () => {
  test("without a passing eval for the turn's model, the universal cartridge keeps the body", async () => {
    const { root, registry } = await setup();
    await storePassing(root, "model-b");
    const plan = await resolveExecutionPlan(registry, new CartridgeLoader(), await registry.list("tester"), {
      mode: "plan",
      message: "hello",
      identity: "tester",
      universal: ["engineering"],
      model: "model-a",
      catalog: createSkillCatalogBuilder(),
    });

    expect(universalContent(plan)).toContain("RECALL SKILL BODY");
  });

  test("with a passing eval for the turn's model, the body becomes a catalog line", async () => {
    const { root, registry } = await setup();
    await storePassing(root, "model-a", "fake");
    const plan = await resolveExecutionPlan(registry, new CartridgeLoader(), await registry.list("tester"), {
      mode: "plan",
      message: "hello",
      identity: "tester",
      universal: ["engineering"],
      model: "model-a",
      provider: "fake",
      catalog: createSkillCatalogBuilder(),
    });

    const content = universalContent(plan);
    expect(content).not.toContain("RECALL SKILL BODY");
    expect(content).toContain(`recall-history: ${DESCRIPTION}`);
  });
});
