import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * The experiment must not become production behaviour by accident. This pins the claim the ADR
 * makes: nothing outside `src/experiments/pq` imports the experiment, and the experiment itself
 * imports only the standard library and its own modules — no network client, no credential.
 */
const ROOT = join(import.meta.dir, "..", "..");
const EXPERIMENT = join(ROOT, "src", "experiments", "pq");

function sources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) sources(full, out);
    else if (full.endsWith(".ts") || full.endsWith(".tsx")) out.push(full);
  }
  return out;
}

const IMPORTS = /^\s*import\s[^;]*?from\s*["']([^"']+)["']/gm;
const importsOf = (file: string): string[] => [...readFileSync(file, "utf8").matchAll(IMPORTS)].map((m) => m[1]!);

describe("PQ-ISO the experiment stays isolated", () => {
  test("no runtime or package source imports the experiment", () => {
    const offenders = [...sources(join(ROOT, "src")), ...sources(join(ROOT, "packages"))]
      .filter((file) => !file.startsWith(EXPERIMENT + "/"))
      .filter((file) => importsOf(file).some((specifier) => specifier.includes("experiments/pq")));
    expect(offenders).toEqual([]);
  });

  test("the experiment imports only node built-ins and its own modules", () => {
    for (const file of sources(EXPERIMENT)) {
      for (const specifier of importsOf(file)) {
        const allowed = specifier.startsWith("node:") || specifier.startsWith("./");
        expect({ file: file.slice(ROOT.length + 1), specifier, allowed }).toEqual({
          file: file.slice(ROOT.length + 1), specifier, allowed: true,
        });
      }
    }
  });

  test("the experiment never reads a credential or an environment secret", () => {
    for (const file of sources(EXPERIMENT)) {
      const text = readFileSync(file, "utf8");
      expect({ file, secrets: /process\.env\.[A-Z_]*(KEY|TOKEN|SECRET|PASSWORD)/.test(text) }).toEqual({ file, secrets: false });
    }
  });
});
