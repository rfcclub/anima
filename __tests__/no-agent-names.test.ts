// Product source must not know any agent by name: names belong to the roster and per-agent configuration.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readRosterAgentIds } from "../packages/identity-runtime/src/roster";
import allowlist from "./no-agent-names.allowlist.json";

const ROOT = join(import.meta.dir, "..");
const SOURCE = ["src/**/*", "scripts/**/*", "packages/*/src/**/*"];
const SKIP = /(^|\/)(node_modules|dist|tests?|__tests__|fixtures)\/|\.(test|spec)\.|\.(png|jpe?g|gif|webp|ico|woff2?|mp3|ogg)$/;

/** Matches a name as a whole word or as one segment of a camelCase, snake_case or kebab-case identifier. */
export function nameMatcher(names: string[]): (text: string) => boolean {
  const lower = names.join("|");
  const upper = lower.toUpperCase();
  const capital = names.map((n) => n.charAt(0).toUpperCase() + n.slice(1)).join("|");
  const pattern = new RegExp(
    `(?<![A-Za-z0-9])(${lower})(?![a-z])|(?<![A-Z0-9])(${upper})(?![A-Za-z])|(${capital})(?![a-z])`,
  );
  return (text) => pattern.test(text);
}

function filesWithNames(): string[] {
  const names = readRosterAgentIds(join(ROOT, "data", "colony.json"));
  expect(names.length).toBeGreaterThan(0);
  const hasName = nameMatcher(names);
  const found = new Set<string>();
  for (const pattern of SOURCE) {
    for (const file of new Bun.Glob(pattern).scanSync({ cwd: ROOT })) {
      if (SKIP.test(file)) continue;
      if (hasName(file) || hasName(readFileSync(join(ROOT, file), "utf8"))) found.add(file);
    }
  }
  return [...found].sort();
}

test("the matcher sees identifier segments and ignores ordinary words", () => {
  const hasName = nameMatcher(["sam", "eli"]);
  for (const text of ['"sam"', "SAM_TOKEN", "getEliService", "eli-runtime", "sam_rows"]) expect(hasName(text)).toBe(true);
  for (const text of ["sample", "delivery", "Delivery", "believe", "SAMPLE_RATE", "isSame"]) expect(hasName(text)).toBe(false);
  expect(nameMatcher(["abel"])("placeLabel")).toBe(false);
});

test("no source file outside the allowlist names an agent", () => {
  const allowed = new Set<string>(allowlist);
  expect(filesWithNames().filter((file) => !allowed.has(file))).toEqual([]);
});
