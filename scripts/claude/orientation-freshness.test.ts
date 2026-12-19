import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ORIENTATIONS, orientationSource, orientationWarning } from "./orientation.ts";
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
      sourceDate: (_path, file) => (file === "CLAUDE.md" ? "2000-01-01" : "2999-01-01"),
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

describe("freshness sources match what each head was written from", () => {
  test("every head declares the repository and paths it was written from", () => {
    for (const entry of ORIENTATIONS) {
      expect(entry.checks.length).toBeGreaterThan(0);
      for (const check of entry.checks) {
        expect(check.repository.length).toBeGreaterThan(0);
        expect(check.path.length).toBeGreaterThan(0);
      }
    }
  });

  test("orca's freshness follows the anima files its head was written from, not an orca README", () => {
    const orca = ORIENTATIONS.find((entry) => entry.project === "orca")!;
    expect(orca.checks.every((check) => check.repository === "anima")).toBe(true);
    expect(orca.checks.map((check) => check.path)).toContain("openspec/changes");
    const paths: string[] = [];
    const reports = checkFreshness([orca], {
      roots: [],
      checkout: (repository) => (repository === "anima" ? "/checkout/anima" : undefined),
      sourceDate: (_path, file) => {
        paths.push(file);
        return file === "openspec/changes" ? "2999-01-01" : orca.date;
      },
    });
    expect(paths).toContain("openspec/changes");
    expect(reports).toEqual([{ project: "orca", status: "stale", message: expect.stringContaining("older than its source") }]);
  });

  test("the anima head checks both of the files its source names", () => {
    const anima = ORIENTATIONS.find((entry) => entry.project === "anima")!;
    expect(anima.checks.map((check) => check.path).sort()).toEqual(["CLAUDE.md", "README.md"]);
  });

  test("a head is stale when any checked file changed after the recorded date, newest wins", () => {
    const anima = ORIENTATIONS.find((entry) => entry.project === "anima")!;
    const dates: Record<string, string> = { "README.md": "2000-01-01", "CLAUDE.md": "2999-01-01" };
    const seen: string[] = [];
    const reports = checkFreshness([anima], {
      roots: [],
      checkout: () => "/checkout/anima",
      sourceDate: (_path, file) => {
        seen.push(file);
        return dates[file];
      },
    });
    // Both declared files are read, and the newest one decides staleness, so a
    // changed CLAUDE.md cannot be masked by an unchanged README.md.
    expect(seen.sort()).toEqual(["CLAUDE.md", "README.md"]);
    expect(reports).toEqual([{ project: "anima", status: "stale", message: expect.stringContaining("older than its source") }]);
  });

  test("the garden-hub head checks both files its source line names", () => {
    const garden = ORIENTATIONS.find((entry) => entry.project === "garden-hub")!;
    expect(garden.checks.map((check) => check.path).sort()).toEqual(["INSTALL.md", "README.md"]);
  });

  test("each head's injected source line names exactly the repository paths it checks", () => {
    for (const entry of ORIENTATIONS) {
      const line = orientationSource(entry);
      for (const check of entry.checks) {
        expect(line).toContain(check.path);
        expect(line).toContain(`rfcclub/${check.repository}`);
      }
    }
  });

  test("a head whose sources cannot be read is unverified, never current", () => {
    const orca = ORIENTATIONS.find((entry) => entry.project === "orca")!;
    expect(checkFreshness([orca], { roots: [], checkout: () => undefined })).toEqual([
      { project: "orca", status: "unverified", reason: expect.stringContaining("no checkout of anima") },
    ]);
  });
});
