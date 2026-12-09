import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { resolveSkillPath, runSkillsCli } from "../../src/skills/cli";
import { readSkillSubject } from "../../src/skills/eval-file";
import { evalResultKey, skillEvalPath } from "../../src/skills/eval-store";
import { ACTIVATE_TOOL } from "../../src/skills/eval";
import type { Provider } from "../../src/providers/interface";

/** A read-only room config lookup, so the test never loads the runtime's AgentLoader. */
function roomConfigLoader() {
  return async () => ({ provider: { type: "fake", model: "model-a" } });
}

const DESCRIPTION = "Query long-term memory before answering a question about past decisions.";

async function setup(activation: string): Promise<{ root: string; roomsDir: string; skillPath: string; evalSet: string }> {
  const root = await mkdtemp(join(tmpdir(), "skill-eval-cli-"));
  const skills = join(root, "skills");
  const shared = join(root, "cartridges", "shared");
  const roomsDir = join(root, "rooms");
  await mkdir(skills, { recursive: true });
  await mkdir(shared, { recursive: true });
  await mkdir(join(roomsDir, "cleo"), { recursive: true });
  const skillPath = join(skills, "recall-history.md");
  await writeFile(skillPath, `---\ntype: skill\nname: recall-history\ndescription: ${DESCRIPTION}\n---\n\nRECALL BODY\n`);
  await writeFile(join(shared, "programming.md"), `---\ncategory: craft\nkind: role\nname: programming\n${activation}---\n\n# Programming\n`);
  await writeFile(join(roomsDir, "cleo", "config.yaml"), `
identity:
  name: cleo
  label: cleo
provider:
  type: fake
  model: model-a
policy:
  allowedRoots: ["/tmp"]
session:
  defaultMode: edit
boot:
  gene: gene.md
  sessionContext:
    - AGENTS.md
`);
  const evalSet = join(root, "eval-set.json");
  await writeFile(evalSet, JSON.stringify([
    { query: "what did we decide about the retry budget", should_trigger: true },
    { query: "write a function that reverses a string", should_trigger: false },
  ]));
  return { root, roomsDir, skillPath, evalSet };
}

function fakeProvider(): Provider {
  return {
    name: "fake",
    async query(request) {
      const last = request.messages[request.messages.length - 1];
      const text = typeof last?.content === "string" ? last.content : "";
      return text.startsWith("what did we decide")
        ? {
            message: { role: "assistant", content: null },
            tool_calls: [{ id: "c1", name: ACTIVATE_TOOL, arguments: JSON.stringify({ name: "recall-history" }) }],
          }
        : { message: { role: "assistant", content: "answer" } };
    },
  };
}

describe("anima skills eval", () => {
  test("runs the eval and stores a passing result next to the skill", async () => {
    const { root, roomsDir, skillPath, evalSet } = await setup("guides:\n  - name: recall-history\n    activation: on-demand\n");
    const out: string[] = [];
    const code = await runSkillsCli(
      ["eval", "recall-history", "--eval-set", evalSet, "--agent", "cleo"],
      {
        projectRoot: root,
        resolveRoomsDir: () => roomsDir,
        loadRoomConfig: roomConfigLoader(),
        createProvider: async () => fakeProvider(),
        write: (s) => out.push(s),
        error: (s) => { throw new Error(s); },
      },
    );

    expect(code).toBe(0);
    expect(out.join("")).toContain("PASS");
    const stored = JSON.parse(await Bun.file(skillEvalPath(skillPath)).text());
    expect(stored.results[evalResultKey("model-a", "fake")]!.passed).toBe(true);
  });

  test("--dry-run measures without storing a result", async () => {
    const { root, roomsDir, skillPath, evalSet } = await setup("guides:\n  - name: recall-history\n    activation: on-demand\n");
    const code = await runSkillsCli(
      ["eval", "recall-history", "--eval-set", evalSet, "--agent", "cleo", "--dry-run"],
      { projectRoot: root, resolveRoomsDir: () => roomsDir, loadRoomConfig: roomConfigLoader(), createProvider: async () => fakeProvider(), write: () => {}, error: () => {} },
    );

    expect(code).toBe(0);
    expect(await Bun.file(skillEvalPath(skillPath)).exists()).toBe(false);
  });

  test("--description is refused when it would be recorded", async () => {
    const { root, roomsDir, evalSet } = await setup("guides: [recall-history]\n");
    const errors: string[] = [];
    const code = await runSkillsCli(
      ["eval", "recall-history", "--eval-set", evalSet, "--agent", "cleo", "--description", "a draft"],
      { projectRoot: root, resolveRoomsDir: () => roomsDir, loadRoomConfig: roomConfigLoader(), createProvider: async () => fakeProvider(), write: () => {}, error: (s) => errors.push(s) },
    );

    expect(code).toBe(1);
    expect(errors.join("")).toContain("--dry-run");
  });

  test("--tool makes a direct tool call a pass and reports the skill redundant", async () => {
    const { root, roomsDir, skillPath, evalSet } = await setup("guides: [recall-history]\n");
    const out: string[] = [];
    const code = await runSkillsCli(
      ["eval", "recall-history", "--eval-set", evalSet, "--agent", "cleo", "--tool", "recall_search"],
      {
        projectRoot: root,
        resolveRoomsDir: () => roomsDir,
        loadRoomConfig: roomConfigLoader(),
        createProvider: async () => ({
          name: "fake",
          async query(request) {
            const last = request.messages[request.messages.length - 1];
            const text = typeof last?.content === "string" ? last.content : "";
            return text.startsWith("what did we decide")
              ? { message: { role: "assistant", content: null }, tool_calls: [{ id: "c1", name: "recall_search", arguments: "{}" }] }
              : { message: { role: "assistant", content: "answer" } };
          },
        }),
        write: (s) => out.push(s),
        error: (s) => { throw new Error(s); },
      },
    );

    expect(code).toBe(0);
    expect(out.join("")).toContain("redundant");
    const stored = JSON.parse(await Bun.file(skillEvalPath(skillPath)).text());
    expect(stored.results[evalResultKey("model-a", "fake")]!.passed).toBe(true);
  });

  test("the eval pins the provider config: a fallback chain is stripped before the provider is created", async () => {
    const { root, roomsDir, evalSet } = await setup("guides: [recall-history]\n");
    const seen: Array<Record<string, unknown>> = [];
    const code = await runSkillsCli(
      ["eval", "recall-history", "--eval-set", evalSet, "--agent", "cleo"],
      {
        projectRoot: root,
        resolveRoomsDir: () => roomsDir,
        loadRoomConfig: async () => ({
          provider: {
            type: "fake",
            model: "model-a",
            fallback: [{ type: "fake", model: "model-b" }],
          },
        }),
        createProvider: async (_agent, config) => {
          seen.push(config as unknown as Record<string, unknown>);
          return fakeProvider();
        },
        write: () => {},
        error: (s) => { throw new Error(s); },
      },
    );

    expect(code).toBe(0);
    expect(seen[0]).not.toHaveProperty("fallback");
    expect(seen[0]!.model).toBe("model-a");
  });

  test("an unknown skill fails and names it", async () => {
    const { root, roomsDir, evalSet } = await setup("guides: [recall-history]\n");
    const errors: string[] = [];
    const code = await runSkillsCli(
      ["eval", "nope", "--eval-set", evalSet, "--agent", "cleo"],
      { projectRoot: root, resolveRoomsDir: () => roomsDir, loadRoomConfig: roomConfigLoader(), createProvider: async () => fakeProvider(), write: () => {}, error: (s) => errors.push(s) },
    );

    expect(code).toBe(1);
    expect(errors.join("")).toContain("nope");
  });
});

describe("a directory skill is named after its directory", () => {
  test("without a frontmatter name, skills/<name>/SKILL.md is measured as <name>", async () => {
    const root = await mkdtemp(join(tmpdir(), "skill-subject-"));
    await mkdir(join(root, "skills", "recall-history"), { recursive: true });
    const skillPath = join(root, "skills", "recall-history", "SKILL.md");
    await writeFile(skillPath, `---\ntype: skill\ndescription: ${DESCRIPTION}\n---\n\nRECALL BODY\n`);

    const subject = await readSkillSubject(skillPath);

    // A well-formed directory skill relies on its directory name; falling back to
    // "SKILL" would make the eval measure an activation of a different name.
    expect(subject.name).toBe("recall-history");
  });

  test("a frontmatter name still wins", async () => {
    const root = await mkdtemp(join(tmpdir(), "skill-subject-"));
    await mkdir(join(root, "skills", "recall-history"), { recursive: true });
    const skillPath = join(root, "skills", "recall-history", "SKILL.md");
    await writeFile(skillPath, `---\ntype: skill\nname: memory-recall\ndescription: ${DESCRIPTION}\n---\n\nRECALL BODY\n`);

    expect((await readSkillSubject(skillPath)).name).toBe("memory-recall");
  });
});

describe("anima skills eval path resolution", () => {
  test("a bare skill name resolves inside the root's skills directory", async () => {
    const { root, skillPath } = await setup("guides: [recall-history]\n");

    expect(resolveSkillPath("recall-history", [root])).toBe(skillPath);
  });

  test("a name that steps out of the skills directory is refused", async () => {
    const { root } = await setup("guides: [recall-history]\n");
    // A file next to the root, reachable only by stepping out of `skills/`.
    const secret = join(root, "secret.md");
    await writeFile(secret, `---\nname: secret\ndescription: leak\n---\n\nSECRET\n`);

    for (const name of ["../secret", "../../etc/passwd", "skills/../../secret", "..\\\\secret", secret]) {
      expect(resolveSkillPath(name, [root])).toBeNull();
    }
  });

  test("an absolute path outside every root is refused, so no eval result is written there", async () => {
    const { root, roomsDir, evalSet } = await setup("guides: [recall-history]\n");
    const outside = await mkdtemp(join(tmpdir(), "skill-eval-outside-"));
    const secret = join(outside, "secret.md");
    await writeFile(secret, `---\nname: secret\ndescription: leak\n---\n\nSECRET\n`);
    const errors: string[] = [];

    const code = await runSkillsCli(
      ["eval", secret, "--eval-set", evalSet, "--agent", "cleo"],
      {
        projectRoot: root,
        resolveRoomsDir: () => roomsDir,
        loadRoomConfig: roomConfigLoader(),
        createProvider: async () => fakeProvider(),
        write: () => {},
        error: (s) => errors.push(s),
      },
    );

    expect(code).toBe(1);
    expect(errors.join("")).toContain("skill not found");
    // Nothing was recorded next to the file outside the roots.
    expect(await Bun.file(join(outside, "secret.eval.json")).exists()).toBe(false);
  });

  test("a skill file inside a root is still accepted by path", async () => {
    const { root, skillPath } = await setup("guides: [recall-history]\n");

    expect(resolveSkillPath(skillPath, [root])).toBe(resolve(skillPath));
  });
});
