import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMapping, decideRoster, formatLogEntry, installStage, parseMapping, stage } from "./deploy-overlay.ts";

const PLACEHOLDER = JSON.stringify({ agents: ["agent-a"] });
const REAL = JSON.stringify({ agents: ["real-a"] });

test("without an overlay a differing roster stops the deploy and names the cause", () => {
  const d = decideRoster(PLACEHOLDER, REAL, false, false);
  expect(d.ok).toBe(false);
  expect(d.reason).toContain("no private overlay is configured");
});

test("with the overlay the roster is unchanged and the deploy continues", () => {
  expect(decideRoster(REAL, JSON.stringify({ agents: ["real-a"] }), true, false).ok).toBe(true);
});

test("an overlay roster that differs from the runtime one stops unless allowed", () => {
  expect(decideRoster(PLACEHOLDER, REAL, true, false).ok).toBe(false);
  expect(decideRoster(PLACEHOLDER, REAL, true, true).ok).toBe(true);
});

test("an invalid roster fails closed and a first install passes", () => {
  expect(decideRoster("{", REAL, true, false).ok).toBe(false);
  expect(decideRoster(REAL, null, false, false).ok).toBe(true);
});

test("applyMapping replaces the longest placeholder first", () => {
  expect(applyMapping("agent-a agent-ab", { "agent-a": "x", "agent-ab": "y" })).toBe("x y");
});

test("parseMapping rejects non-string values", () => {
  expect(() => parseMapping('{"a":1}')).toThrow();
});

test("stage rewrites a copy, leaves the source alone, and installs the overlay roster", () => {
  const root = mkdtempSync(join(tmpdir(), "overlay-"));
  const src = join(root, "src");
  const dest = join(root, "dest");
  const ov = join(root, "ov");
  mkdirSync(join(src, "data"), { recursive: true });
  mkdirSync(ov);
  writeFileSync(join(src, "a.ts"), 'const n = "agent-a";');
  writeFileSync(join(src, "data", "colony.json"), PLACEHOLDER);
  writeFileSync(join(ov, "colony.json"), REAL);
  writeFileSync(join(ov, "mapping.json"), '{"agent-a":"real-a"}');
  expect(stage(src, dest, ov)).toBeGreaterThan(0);
  expect(readFileSync(join(dest, "a.ts"), "utf8")).toBe('const n = "real-a";');
  expect(readFileSync(join(dest, "data", "colony.json"), "utf8")).toBe(REAL);
  expect(readFileSync(join(src, "a.ts"), "utf8")).toBe('const n = "agent-a";');
});

test("log entry has every field", () => {
  const e = formatLogEntry({ time: "t", commit: "c", version: "v", why: "w", evidence: "e", undo: "u" });
  for (const k of ["time", "commit", "version", "why", "evidence", "undo"]) expect(e).toContain(`- ${k}:`);
});

test("a staged copy of a workspace can be built, because its packages are installed in the copy", async () => {
  const root = mkdtempSync(join(tmpdir(), "overlay-ws-"));
  const src = join(root, "src");
  const dest = join(root, "dest");
  const ov = join(root, "ov");
  mkdirSync(join(src, "packages", "p"), { recursive: true });
  mkdirSync(ov);
  writeFileSync(join(src, "package.json"), JSON.stringify({ name: "r", workspaces: ["packages/*"], dependencies: { "@t/p": "workspace:*" } }));
  writeFileSync(join(src, "packages", "p", "package.json"), JSON.stringify({ name: "@t/p", version: "1.0.0", module: "index.ts" }));
  writeFileSync(join(src, "packages", "p", "index.ts"), "export const n = 1;");
  writeFileSync(join(src, "entry.ts"), 'import { n } from "@t/p"; console.log(n);');
  writeFileSync(join(ov, "colony.json"), REAL);
  writeFileSync(join(ov, "mapping.json"), "{}");
  stage(src, dest, ov);
  installStage(dest);
  const built = await Bun.build({ entrypoints: [join(dest, "entry.ts")], target: "bun" });
  expect(built.success).toBe(true);
}, 60000);
