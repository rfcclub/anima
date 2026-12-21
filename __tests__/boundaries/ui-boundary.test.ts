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
  // Ratchet: these imports exist until #27 moves the UI-hosted server handlers out of src/ui.
  // New violations fail now; fixing one without removing it here also fails, so the list only shrinks.
  // When #27 lands, empty this list.
  const KNOWN_PRE_27 = [
    "src/ui/types/index.ts -> src/agents/loader",
    "src/ui/features/town/api/talk.ts -> src/agents/loader",
    "src/ui/features/town/api/talk.ts -> src/agents/session",
    "src/ui/features/town/api/talk.ts -> src/agents/messages",
    "src/ui/features/town/api/talk.ts -> src/agents/prompter",
    "src/ui/features/town/api/talk.ts -> src/tools/definitions",
    "src/ui/features/town/api/talk.ts -> src/tools/executor",
    "src/ui/features/town/api/talk.ts -> src/evaluation/sentinel-gate",
    "src/ui/features/town/api/talk.ts -> src/memory/session-store",
    "src/ui/features/town/api/talk.ts -> src/memory/jsonl-store",
    "src/ui/features/town/api/lifecycle.ts -> src/agents/loader",
    "src/ui/features/agents/api/agents.ts -> src/agents/loader",
    "src/ui/features/agents/api/agents.ts -> src/continuity/agent-controls",
    "src/ui/features/castle/api/status.ts -> src/agents/loader",
    "src/ui/services/session-store.ts -> src/memory/session-store",
  ];
  test("src/ui/** adds no forbidden imports beyond the known pre-#27 set", () => {
    const found = findUiBoundaryViolations(ROOT);
    const key = (v: { file: string; target: string }) => `${v.file} -> ${v.target}`;
    const known = new Set(KNOWN_PRE_27);
    const added = found.filter((v) => !known.has(key(v))).map(formatUiBoundaryViolation);
    expect(added).toEqual([]);
    const present = new Set(found.map(key));
    expect(KNOWN_PRE_27.filter((k) => !present.has(k))).toEqual([]);
  });
});
