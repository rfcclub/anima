import { describe, test, expect } from "bun:test";
import { CartridgeLoader } from "../../src/cartridge/loader";
import type { CartridgeEntry } from "../../src/cartridge/registry";

function entry(name: string, kind: CartridgeEntry["kind"], triggers: CartridgeEntry["triggers"]): CartridgeEntry {
  return {
    category: "craft",
    kind,
    name,
    path: `/test/${name}.md`,
    content: `# ${name}`,
    scope: "shared",
    triggers,
  };
}

describe("task triggers match whole words", () => {
  test("'points' does not select the TypeScript pack", () => {
    const loader = new CartridgeLoader();
    const entries = [entry("typescript", "language", { task: ["typescript", "ts"] })];

    expect(loader.resolveLayer("language", entries, { mode: "edit", message: "add the points total" })).toHaveLength(0);
  });

  test("'happy' does not select the Python pack", () => {
    const loader = new CartridgeLoader();
    const entries = [entry("python", "language", { task: ["python", "py"] })];

    expect(loader.resolveLayer("language", entries, { mode: "edit", message: "a happy greeting" })).toHaveLength(0);
  });

  test("a whole-word trigger still matches, including punctuation-edged triggers", () => {
    const loader = new CartridgeLoader();
    const entries = [entry("typescript", "language", { task: ["ts", ".ts"] })];

    expect(loader.resolveLayer("language", entries, { mode: "edit", message: "fix the ts module" })).toHaveLength(1);
    expect(loader.resolveLayer("language", entries, { mode: "edit", message: "fix file.ts" })).toHaveLength(1);
    expect(loader.resolveLayer("language", entries, { mode: "edit", message: "fix file.tsx" })).toHaveLength(0);
  });

  test("a non-English trigger selects its cartridge in a message in that language", () => {
    const loader = new CartridgeLoader();
    const entries = [entry("typing", "task", { task: ["добавить тест"] })];

    expect(loader.resolveLayer("task", entries, { mode: "edit", message: "Пожалуйста, добавь тест" })).toHaveLength(0);
    expect(loader.resolveLayer("task", entries, { mode: "edit", message: "Нужно добавить тест в модуль" })).toHaveLength(1);
  });
});

describe("task patterns match whole words", () => {
  test("a pattern inside a longer word does not pick its category", () => {
    const loader = new CartridgeLoader();
    expect(loader.taskToCategory("check the points", { craft: ["ts"] })).toBeNull();
    expect(loader.taskToCategory("fix the ts module", { craft: ["ts"] })).toBe("craft");
  });
});

describe("programming mode trigger", () => {
  test("programming scores on its mode trigger in the matching mode", async () => {
    const { readFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const yaml = await import("js-yaml");
    const raw = await readFile(join(import.meta.dir, "../../cartridges/shared/programming.md"), "utf8");
    const frontmatter = yaml.load(raw.match(/^---\n([\s\S]*?)\n---/)![1]) as CartridgeEntry;

    const loader = new CartridgeLoader();
    const entries: CartridgeEntry[] = [{
      category: "craft",
      kind: "role",
      name: String(frontmatter.name),
      path: "cartridges/shared/programming.md",
      content: "# Programming",
      scope: "shared",
      triggers: frontmatter.triggers,
    }];

    const edit = loader.resolveLayer("role", entries, { mode: "edit", message: "hello there" });
    const auto = loader.resolveLayer("role", entries, { mode: "auto", message: "hello there" });
    const plan = loader.resolveLayer("role", entries, { mode: "plan", message: "hello there" });

    expect(edit[0]?.entry.name).toBe("programming");
    expect(edit[0]?.source).toBe("mode");
    expect(auto[0]?.entry.name).toBe("programming");
    expect(plan).toHaveLength(0);
  });
});

describe("shipped triggers keep the inflected forms they relied on", () => {
  test("'tests' still selects the programming role", async () => {
    const { readFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const yaml = await import("js-yaml");
    const raw = await readFile(join(import.meta.dir, "../../cartridges/shared/programming.md"), "utf8");
    const frontmatter = yaml.load(raw.match(/^---\n([\s\S]*?)\n---/)![1]) as CartridgeEntry;

    const loader = new CartridgeLoader();
    const entries: CartridgeEntry[] = [{
      category: "craft",
      kind: "role",
      name: String(frontmatter.name),
      path: "cartridges/shared/programming.md",
      content: "# Programming",
      scope: "shared",
      triggers: frontmatter.triggers,
    }];

    expect(loader.resolveLayer("role", entries, { mode: "plan", message: "run the tests" })[0]?.entry.name).toBe("programming");
  });
});

describe("a trigger that starts with punctuation is bounded only after it", () => {
  test("'.ts' matches a file suffix but not a longer extension", () => {
    const loader = new CartridgeLoader();
    const entries = [entry("typescript", "language", { task: [".ts"] })];

    expect(loader.resolveLayer("language", entries, { mode: "edit", message: "fix file.ts" })).toHaveLength(1);
    expect(loader.resolveLayer("language", entries, { mode: "edit", message: "fix file.tsx" })).toHaveLength(0);
  });
});
