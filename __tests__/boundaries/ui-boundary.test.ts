import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { findUiBoundaryViolations, findUiBoundaryViolationsInSource, formatUiBoundaryViolation } from "./ui-boundary";

const ROOT = join(import.meta.dir, "..", "..");
const FILE = join(ROOT, "src", "ui", "features", "x", "a.ts");
const check = (src: string) => findUiBoundaryViolationsInSource(src, FILE, ROOT);

describe("UI import boundary (fixtures, no production files touched)", () => {
  test("forbidden relative import fails with source and resolved target", () => {
    const [v] = check(`import { x } from "../../../agents/loader";`);
    expect(formatUiBoundaryViolation(v)).toBe(
      "src/ui/features/x/a.ts:1 imports forbidden src/agents/loader (../../../agents/loader)",
    );
  });
  test.each(["agents", "tools", "memory", "continuity", "evaluation"])("%s is forbidden", (d) => {
    expect(check(`import "../../../${d}/y";`)).toHaveLength(1);
  });
  test("literal re-exports and dynamic imports fail", () => {
    expect(check(`export * from "../../../tools/a";\nexport { b } from "../../../memory/b";`)).toHaveLength(2);
    expect(check(`const m = await import("../../../continuity/c");`)).toHaveLength(1);
  });
  test("allowed UI and shared imports pass", () => {
    expect(check(`import a from "../../lib/a";\nimport b from "../../../shared/b";\nimport r from "react";`)).toEqual([]);
  });
  test("similarly named non-matching paths pass", () => {
    expect(
      check(`import a from "./agents/x";\nimport b from "../../../agents-extra/y";\nimport c from "../../../ui/memory/z";`),
    ).toEqual([]);
  });
  test("no path aliases are configured, so none can bypass the check", () => {
    expect(readFileSync(join(ROOT, "tsconfig.json"), "utf-8")).not.toContain('"paths"');
  });
  // Enable once #27 removes the UI-hosted server handlers; on the current tree it would fail.
  test.todo("src/ui/** has no forbidden imports on the production tree", () => {
    expect(findUiBoundaryViolations(ROOT).map(formatUiBoundaryViolation)).toEqual([]);
  });
});
