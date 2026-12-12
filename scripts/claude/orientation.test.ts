import { describe, expect, test } from "bun:test";
import {
  ORIENTATION_BUDGET_CHARS,
  ORIENTATION_MIN_ENTRY_CHARS,
  ORIENTATIONS,
  orientationWarning,
  projectForDirectory,
  projectMentions,
  renderOrientation,
  selectOrientations,
} from "./orientation.ts";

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
});

describe("orientation content", () => {
  test("all four projects have an orientation with a source and a recorded date", () => {
    expect(ORIENTATIONS.map((entry) => entry.project).sort()).toEqual(["anima", "colony-mesh", "garden-hub", "orca"]);
    for (const entry of ORIENTATIONS) {
      expect(entry.source.length).toBeGreaterThan(0);
      expect(entry.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      const text = renderOrientation(entry);
      expect(text).toContain(`source: ${entry.source}`);
      expect(text).toContain(`recorded ${entry.date}`);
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

  // The checked-in question set: basic questions per project must be answered by the head alone.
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

  test.each(Object.entries(questions))("the %s head answers the checked-in question set", (project, entries) => {
    const entry = ORIENTATIONS.find((candidate) => candidate.project === project)!;
    const text = renderOrientation(entry);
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
    const { blocks } = selectOrientations("orca");
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toContain("Orientation: orca");
  });

  test("a working directory inside a project selects that project for any prompt", () => {
    const { blocks } = selectOrientations("what does this repo do", "garden-hub");
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toContain("Orientation: garden-hub");
  });

  test("an unrelated prompt in an unrelated directory selects nothing", () => {
    expect(selectOrientations("please inspect the compiler boundaries", undefined).blocks).toEqual([]);
  });

  test("the cwd project is not duplicated when the prompt also names it", () => {
    expect(selectOrientations("colony-mesh status", "colony-mesh").blocks).toHaveLength(1);
  });

  test("a prompt naming several projects stays within the output budget", () => {
    const { blocks } = selectOrientations("compare anima, orca, colony-mesh and garden-hub");
    expect(blocks.length).toBeGreaterThan(1);
    expect(blocks.join("\n\n").length).toBeLessThanOrEqual(ORIENTATION_BUDGET_CHARS);
    expect(blocks[0]).toContain("Orientation: anima");
  });

  test("a budget too small for a full head defers the entries instead of emitting a stub", () => {
    const tight = selectOrientations("anima orca garden-hub colony-mesh", undefined, { budgetChars: ORIENTATION_MIN_ENTRY_CHARS * 2 - 1 });
    expect(tight.blocks).toEqual([]);
    expect(tight.deferred).toEqual(["anima", "orca", "garden-hub", "colony-mesh"]);
  });

  test("one project that does not fit its share is deferred while the others are emitted", () => {
    const { blocks, deferred } = selectOrientations("anima orca", undefined, { budgetChars: ORIENTATION_MIN_ENTRY_CHARS * 2 + 40 });
    expect(blocks.some((block) => block.includes("Orientation: anima"))).toBe(true);
    expect(deferred).toEqual(["orca"]);
  });

  test("changed orientation content renders differently, so the seen key covers it", () => {
    const entry = ORIENTATIONS[0];
    expect(renderOrientation({ ...entry, summary: `${entry.summary} New fact.` })).not.toBe(renderOrientation(entry));
  });

  test("a stale source is marked stale inside the injected head", () => {
    const { blocks } = selectOrientations("anima", undefined, { freshness: () => "stale" });
    expect(blocks[0]).toContain("STALE");
  });
});

describe("orientationWarning", () => {
  test("a source newer than the recorded date reports staleness", () => {
    expect(orientationWarning(ORIENTATIONS[0], "2999-01-01")).toContain("search the repo");
  });

  test("a source at or before the recorded date is not stale", () => {
    expect(orientationWarning(ORIENTATIONS[0], "2000-01-01")).toBeUndefined();
    expect(orientationWarning(ORIENTATIONS[0], ORIENTATIONS[0].date)).toBeUndefined();
    expect(orientationWarning(ORIENTATIONS[0], undefined)).toBeUndefined();
  });
});

describe("working directory allocation", () => {
  test("the cwd project is not added when the prompt names another project", () => {
    // Reviewer finding: in an anima cwd, naming orca must inject orca alone and
    // spend the whole share on it, not split the budget with anima.
    const { blocks } = selectOrientations("how do I verify a change with orca", "anima");
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toContain("Orientation: orca");
    expect(blocks.some((block) => block.includes("Orientation: anima"))).toBe(false);
  });

  test("the cwd project is still added when the prompt names none of the four", () => {
    const { blocks } = selectOrientations("what does this repo do", "anima");
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toContain("Orientation: anima");
  });
});
