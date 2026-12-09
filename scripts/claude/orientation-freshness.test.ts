import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ORIENTATIONS, orientationWarning } from "./orientation.ts";
import { checkFreshness } from "./orientation-freshness.ts";

const dirs: string[] = [];
function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "anima-orientation-freshness-"));
  dirs.push(dir);
  return dir;
}

describe("checkFreshness", () => {
  test("without a checkout every head is unverified, never guessed", () => {
    const reports = checkFreshness(ORIENTATIONS, {
      roots: ["/nonexistent-root"],
      sourceDate: () => "2999-01-01",
    });
    // No checkout is found, so every head is unverified rather than guessed.
    expect(reports.every((report) => report.status === "unverified")).toBe(true);
  });

  test("a source newer than the recorded date is reported stale, not silently accepted", () => {
    const anima = ORIENTATIONS.find((entry) => entry.project === "anima")!;
    expect(orientationWarning(anima, "2999-01-01")).toContain("older than its source");
    expect(orientationWarning(anima, anima.date)).toBeUndefined();
  });

  test("a checkout found under a work tree is verified with its file date", () => {
    const root = workspace();
    const tree = join(root, "anima", "w1234", "tree");
    mkdirSync(tree, { recursive: true });
    mkdirSync(join(tree, ".git"), { recursive: true });
    const reports = checkFreshness([ORIENTATIONS.find((entry) => entry.project === "anima")!], {
      roots: [root],
      sourceDate: (_path, file) => (file === "README.md" ? "2999-01-01" : undefined),
    });
    expect(reports).toEqual([
      { project: "anima", status: "stale", message: expect.stringContaining("older than its source") },
    ]);
    rmSync(root, { recursive: true, force: true });
  });

  test("a checkout whose source is not newer is current", () => {
    const root = workspace();
    const anima = ORIENTATIONS.find((entry) => entry.project === "anima")!;
    const tree = join(root, "anima");
    mkdirSync(join(tree, ".git"), { recursive: true });
    const reports = checkFreshness([anima], { roots: [root], sourceDate: () => anima.date });
    expect(reports).toEqual([{ project: "anima", status: "current" }]);
    rmSync(root, { recursive: true, force: true });
  });
});
