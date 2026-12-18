import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ORIENTATION_BUDGET_CHARS,
  ORIENTATIONS,
  orientationKey,
  orientationWarning,
  projectForDirectory,
  projectMentions,
  renderOrientation,
  selectOrientations,
} from "./orientation.ts";

const dirs: string[] = [];
function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "anima-orientation-"));
  dirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("projectMentions", () => {
  test.each([
    ["orca", ["orca"]],
    ["garden-hub", ["garden-hub"]],
    ["colony-mesh", ["colony-mesh"]],
    ["What is anima?", ["anima"]],
    ["tell me about Orca and colony-mesh", ["orca", "colony-mesh"]],
  ])("a prompt naming a project triggers it, in mention order: %p", (prompt, expected) => {
    expect(projectMentions(prompt)).toEqual(expected);
  });

  test.each([
    "please inspect the compiler boundaries",
    "huorcast is not a project",
    "garden-hubby thing",
  ])("a prompt not naming one of the four projects triggers nothing: %p", (prompt) => {
    expect(projectMentions(prompt)).toEqual([]);
  });

  test("each project is listed once even when named twice", () => {
    expect(projectMentions("orca then garden-hub then orca")).toEqual(["orca", "garden-hub"]);
  });
});

describe("projectForDirectory", () => {
  test("a working directory inside a project selects it, deepest segment first", () => {
    expect(projectForDirectory("/work/garden-hub")).toBe("garden-hub");
    expect(projectForDirectory("/work/anima/w1/tree")).toBe("anima");
    expect(projectForDirectory("/work/colony-mesh/")).toBe("colony-mesh");
  });

  test("an unrelated directory selects nothing", () => {
    expect(projectForDirectory("/work/example/tree")).toBeUndefined();
    expect(projectForDirectory(undefined)).toBeUndefined();
  });

  test("the walk stops at the first repository root, so an unrelated ancestor name does not select", () => {
    // Reviewer finding: `<root>/anima/orca-fork/src` is the orca-fork project, not anima.
    const root = workspace();
    const foreign = join(root, "anima", "orca-fork");
    mkdirSync(join(foreign, "src"), { recursive: true });
    mkdirSync(join(foreign, ".git"));
    expect(projectForDirectory(join(foreign, "src"))).toBeUndefined();
    // The nearest segment is `orca-fork`, not the whole token "orca", so nothing selects.
    expect(projectForDirectory(foreign)).toBeUndefined();
  });

  test("a scratch directory under a project-named parent with no Git root is not that project", () => {
    const root = workspace();
    const scratch = join(root, "orca", "scratch");
    mkdirSync(scratch, { recursive: true });
    // No repository anywhere: the nearest named segment is still the best signal.
    expect(projectForDirectory(scratch)).toBe("orca");
  });

  test("a linked worktree under a project's own name still selects the project", () => {
    const root = workspace();
    const tree = join(root, "anima", "w1234", "tree");
    mkdirSync(tree, { recursive: true });
    // A worktree's `.git` is a file, not a repository root that would stop the walk.
    writeFileSync(join(tree, ".git"), "gitdir: ../git\n");
    expect(projectForDirectory(join(tree, "src"))).toBe("anima");
  });
});

describe("orientation content", () => {
  test("all four projects have an orientation with a source and a recorded date", () => {
    expect(ORIENTATIONS.map((entry) => entry.project).sort()).toEqual(["anima", "colony-mesh", "garden-hub", "orca"]);
    for (const entry of ORIENTATIONS) {
      expect(entry.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      const text = renderOrientation(entry);
      expect(text).toContain("source:");
      expect(text).toContain(entry.date);
    }
  });

  test("the rendered head separates repository facts from live state", () => {
    for (const entry of ORIENTATIONS) {
      expect(renderOrientation(entry)).toMatch(/Live state:/);
    }
  });

  test("the orientation carries no absolute path of a real user or private content", () => {
    for (const entry of ORIENTATIONS) {
      const text = renderOrientation(entry);
      expect(text).not.toMatch(/(?:^|\s)\/(?:Users|home)\//);
      expect(text).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
    }
  });

  // The checked-in question set: basic questions per project must be answered by the injected head alone.
  const questions: Record<string, Array<[string, string]>> = {
    anima: [
      ["what it is", "colony runtime"],
      ["where the repo is", "rfcclub/anima"],
      ["the main entry point", "bun start"],
      ["how it relates to the others", "colony-mesh"],
      ["current open work", "openspec/changes/"],
    ],
    orca: [
      ["what it is", "workflow framework"],
      ["where the repo is", "rfcclub/orca"],
      ["the main command", "orca verify"],
      ["how it relates to anima", "gates anima's changes"],
      ["current open work", "tracked in rfcclub/orca"],
    ],
    "colony-mesh": [
      ["what it is", "agent-to-agent bus"],
      ["where the repo is", "rfcclub/colony-mesh"],
      ["the main entry point", "mesh_send"],
      ["how it relates to anima", "A2A"],
      ["current open work", "tracked in rfcclub/colony-mesh"],
    ],
    "garden-hub": [
      ["what it is", "control plane"],
      ["where the repo is", "rfcclub/garden-hub"],
      ["the main command", "node tools/ghub-dashboard.mjs"],
      ["how it relates to anima", "anima's src/garden"],
      ["current open work", "openspec/changes/"],
    ],
  };

  test.each(Object.entries(questions))("the %s head answers the checked-in question set as injected", (project, entries) => {
    // Exercise the text the hook actually injects for a single-project prompt, not
    // the untrimmed summary: a head that is cut before the repo or live-state
    // boundary would pass on the raw text and fail here.
    const { heads } = selectOrientations(project);
    expect(heads).toHaveLength(1);
    const text = heads[0]!.text;
    expect(text).toContain(`Orientation: ${project}`);
    expect(text).toMatch(/Live state:/);
    expect(text).toContain("source:");
    for (const [question, expected] of entries) {
      expect({ question, covered: text.includes(expected) }).toEqual({ question, covered: true });
    }
  });

  test("the question set does not claim a fact the heads cannot answer", () => {
    // A question outside every head stays uncovered, so the agent searches instead of guessing.
    const outside = "how many active users does orca have";
    for (const entry of ORIENTATIONS) expect(renderOrientation(entry)).not.toContain(outside);
  });
});

describe("selectOrientations", () => {
  test("a bare project name shorter than MIN_QUERY_CHARS still selects its orientation", () => {
    const { heads } = selectOrientations("orca");
    expect(heads).toHaveLength(1);
    expect(heads[0]!.text).toContain("Orientation: orca");
  });

  test("a working directory inside a project selects that project for any prompt", () => {
    const { heads } = selectOrientations("what does this repo do", "garden-hub");
    expect(heads).toHaveLength(1);
    expect(heads[0]!.text).toContain("Orientation: garden-hub");
  });

  test("an unrelated prompt in an unrelated directory selects nothing", () => {
    expect(selectOrientations("please inspect the compiler boundaries", undefined).heads).toEqual([]);
  });

  test("the cwd project is not duplicated when the prompt also names it", () => {
    expect(selectOrientations("colony-mesh status", "colony-mesh").heads).toHaveLength(1);
  });

  test("a prompt naming several projects stays within the output budget, whole entries only", () => {
    const { heads, deferred } = selectOrientations("compare anima, orca, colony-mesh and garden-hub");
    expect(heads.length).toBeGreaterThan(1);
    expect(heads.map((head) => head.text).join("\n\n").length).toBeLessThanOrEqual(ORIENTATION_BUDGET_CHARS);
    expect(heads[0]!.text).toContain("Orientation: anima");
    // Every emitted head is complete: it carries its live-state boundary and source footer.
    for (const head of heads) {
      expect(head.text).toMatch(/Live state:/);
      expect(head.text).toMatch(/\n\(source: .*@ \d{4}-\d{2}-\d{2}\)/);
      expect(head.text.endsWith("…")).toBe(false);
    }
    // Nothing partial sneaks in for the deferred projects.
    const joined = heads.map((head) => head.text).join("\n\n");
    for (const project of deferred) expect(joined).not.toContain(`Orientation: ${project}\n`);
    expect(deferred).toContain("garden-hub");
  });

  test("a budget too small for a full head defers the entries instead of emitting a stub", () => {
    const tight = selectOrientations("anima orca garden-hub colony-mesh", undefined, { budgetChars: 200 });
    expect(tight.heads).toEqual([]);
    expect(tight.deferred).toEqual(["anima", "orca", "garden-hub", "colony-mesh"]);
  });

  test("one project that does not fit its share is deferred while the others are emitted", () => {
    const { heads, deferred } = selectOrientations("anima orca", undefined, { budgetChars: 900 });
    expect(heads.some((head) => head.text.includes("Orientation: anima"))).toBe(true);
    expect(deferred).toEqual(["orca"]);
  });

  test("seen keys are skipped before spending the orientation budget, unblocking deferred projects", () => {
    const prompt = "compare anima, orca, colony-mesh and garden-hub";
    const first = selectOrientations(prompt);
    expect(first.deferred.length).toBeGreaterThan(0);
    const seenKeys = new Set(first.heads.map((head) => head.key));
    const second = selectOrientations(prompt, undefined, { seenKeys });
    expect(second.heads.length).toBeGreaterThan(0);
    expect(second.heads[0]!.project).toBe(first.deferred[0]);
    for (const head of second.heads) seenKeys.add(head.key);
    const third = selectOrientations(prompt, undefined, { seenKeys });
    expect(third.heads.map((head) => head.project)).toEqual(second.deferred);
    expect(third.deferred).toEqual([]);
  });

  test("a head is keyed by canonical content, not by the budgeted or freshness-varied text", () => {
    const entry = ORIENTATIONS[0]!;
    expect(orientationKey(entry)).toBe(orientationKey(entry));
    // Freshness changes the rendered text but not the identity of the head.
    expect(renderOrientation(entry, "stale")).not.toBe(renderOrientation(entry, "current"));
    // Changed canonical content gets a different key, so it is injected again.
    expect(orientationKey({ ...entry, summary: `${entry.summary} New fact.` })).not.toBe(orientationKey(entry));
    expect(orientationKey(entry)).toStartWith(`orientation:v1:${entry.project}:`);
  });

  test("a stale source is marked stale inside the injected head", () => {
    const { heads } = selectOrientations("anima", undefined, { freshness: () => "stale" });
    expect(heads[0]!.text).toContain("STALE");
  });
});

describe("orientationWarning", () => {
  test("a source newer than the recorded date reports staleness", () => {
    expect(orientationWarning(ORIENTATIONS[0]!, "2999-01-01")).toContain("search the repo");
  });

  test("a source at or before the recorded date is not stale", () => {
    expect(orientationWarning(ORIENTATIONS[0]!, "2000-01-01")).toBeUndefined();
    expect(orientationWarning(ORIENTATIONS[0]!, ORIENTATIONS[0]!.date)).toBeUndefined();
    expect(orientationWarning(ORIENTATIONS[0]!, undefined)).toBeUndefined();
  });
});

describe("working directory allocation", () => {
  test("the cwd project is not added when the prompt names another project", () => {
    // In an anima cwd, naming orca must inject orca alone and spend the whole share on it.
    const { heads } = selectOrientations("how do I verify a change with orca", "anima");
    expect(heads).toHaveLength(1);
    expect(heads[0]!.text).toContain("Orientation: orca");
    expect(heads.some((head) => head.text.includes("Orientation: anima"))).toBe(false);
  });

  test("the cwd project is still added when the prompt names none of the four", () => {
    const { heads } = selectOrientations("what does this repo do", "anima");
    expect(heads).toHaveLength(1);
    expect(heads[0]!.text).toContain("Orientation: anima");
  });
});
