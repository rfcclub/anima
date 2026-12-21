import { describe, expect, test } from "bun:test";
import { checkFile, compare } from "./lint";

describe("lint R1", () => {
  test("flags value import from ui into core", () => {
    const v = checkFile("src/ui/services/x.ts", `import { a } from "../../agents/foo";`);
    expect(v.map((x) => x.rule)).toEqual(["R1"]);
    expect(v[0]!.detail).toContain("import type");
  });
  test("allows type-only import, app, features api and tests", () => {
    expect(checkFile("src/ui/services/x.ts", `import type { a } from "../../agents/foo";`)).toEqual([]);
    expect(checkFile("src/ui/app/s.ts", `import { a } from "../../agents/foo";`)).toEqual([]);
    expect(checkFile("src/ui/features/town/api/t.ts", `import { a } from "../../../../session/foo";`)).toEqual([]);
    expect(checkFile("src/ui/services/x.test.ts", `import { a } from "../../agents/foo";`)).toEqual([]);
  });
});

describe("lint R2", () => {
  test("flags provider host outside allowed dirs", () => {
    const v = checkFile("src/foo.ts", `const u = "https://api.openai.com/v1";`);
    expect(v.map((x) => x.rule)).toEqual(["R2"]);
    expect(checkFile("src/providers/foo.ts", `"api.openai.com"`)).toEqual([]);
    expect(checkFile("src/config/foo.ts", `"api.openai.com"`)).toEqual([]);
  });
});

describe("baseline compare", () => {
  const v = (file: string) => ({ file, rule: "R2", detail: "d" });
  test("passes when equal", () => {
    expect(compare([v("a")], { R2: { a: 1 } })).toEqual([]);
  });
  test("fails on new or higher count", () => {
    expect(compare([v("a")], {})).toHaveLength(1);
    expect(compare([v("a"), v("a")], { R2: { a: 1 } })).toHaveLength(1);
  });
  test("fails when baseline lists a fixed violation", () => {
    expect(compare([], { R2: { a: 1 } })).toHaveLength(1);
  });
});
