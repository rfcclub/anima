import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const tracked = () => execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
test("RH-1 regression: generated and runtime artifacts are absent from index", () => {
  const artifacts = tracked().filter(p => (p.startsWith("graphify-out/") && p !== "graphify-out/GRAPH_REPORT.md") ||
    p.startsWith("_archive/") || p.startsWith("state/") || /\.tsbuildinfo$|\.bak|\.tar\.gz$|\.tgz$/.test(p) || p === ".qwen-review-output.json");
  expect(artifacts).toEqual([]);
});
test("RH-2: ignore rules cover artifacts and generated skills but preserve graph report", () => {
  const samples = ["graphify-out/graph.json", "_archive/anything.txt", "state/new.json", "pkg/test.tsbuildinfo", "src/file.bak-1", "pkg/dist.tar.gz", "pkg/anima-adapter-0.1.0.tgz", ".qwen-review-output.json", "packages/context-engine/package-lock.json", "packages/openclaw-anima-adapter/pnpm-lock.yaml",
    ...[".agent", ".claude", ".codex", ".factory", ".gemini", ".qwen"].flatMap(a => [`${a}/skills/openspec-explore/SKILL.md`, `${a}/skills/.openspec-sync.json`])];
  const ignored = execFileSync("git", ["check-ignore", "--no-index", "--stdin"], { cwd: root, input: samples.join("\n") + "\n", encoding: "utf8" }).trim().split("\n");
  expect(ignored).toEqual(samples);
  const report = Bun.spawnSync(["git", "check-ignore", "--no-index", "graphify-out/GRAPH_REPORT.md"], { cwd: root });
  expect(report.exitCode).toBe(1);
});
test("RH-3: only four canonical OpenSpec skills and Bun locks remain tracked", () => {
  const paths = tracked();
  expect(paths.filter(p => /(?:^|\/)openspec-[^/]+\/SKILL.md$/.test(p)).sort()).toEqual(
    ["apply-change", "archive-change", "explore", "propose"].map(n => `skills/openspec-${n}/SKILL.md`).sort());
  expect(paths.filter(p => /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb)$/.test(p))).toEqual([]);
});
test("RH-4: installation and check commands use the same repository skill copier", () => {
  const scripts = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).scripts;
  expect(scripts["skills:sync"]).toBe("bun scripts/sync-skills.ts");
  expect(scripts["skills:check"]).toBe("bun scripts/sync-skills.ts --check");
  expect(scripts.postinstall).toBe("bun run skills:sync");
});
test("RH-5: deleted generated artifacts use bounded binary diffs while source stays textual", () => {
  const output = execFileSync("git", ["check-attr", "diff", "--", "graphify-out/graph.json", "_archive/example.ts", "state/example.json", "scripts/sync-skills.ts"], { cwd: root, encoding: "utf8" });
  expect(output.trim().split("\n")).toEqual([
    "graphify-out/graph.json: diff: unset", "_archive/example.ts: diff: unset", "state/example.json: diff: unset", "scripts/sync-skills.ts: diff: unspecified"
  ]);
});
test("RH-6: CLAUDE.md documents local graph regeneration and ignored graph output", () => {
  const guide = readFileSync(resolve(root, "CLAUDE.md"), "utf8");
  expect(guide).toMatch(/graphify extract/);
  expect(guide).toMatch(/graphify update/);
  expect(guide).toMatch(/graphify-out\//);
});
test("RH-7: only Bun remains the package manager of record", () => {
  const paths = tracked();
  expect(paths.filter(p => /(?:^|\/)pnpm-workspace\.ya?ml$/.test(p))).toEqual([]);
  const manifests = paths.filter(p => /(?:^|\/)package\.json$/.test(p));
  const foreign = manifests.flatMap(p => {
    const scripts: Record<string, string> = JSON.parse(readFileSync(resolve(root, p), "utf8")).scripts ?? {};
    return Object.entries(scripts)
      .filter(([, command]) => FOREIGN_COMMAND.test(command))
      .map(([name]) => `${p}:${name}`);
  });
  expect(foreign).toEqual([]);
});

// RH-7 matcher: a foreign-manager command counts at the start of the string or
// after a shell separator (&&, ||, ;, |, newline), with or without whitespace,
// and is terminated by whitespace or end of string.
const FOREIGN_COMMAND = /(?:^|&&|\|\||;|\||\r?\n)\s*(?:npm|pnpm|yarn)(?:\s|$)/;
const foreignScripts = (scripts: Record<string, string>) =>
  Object.entries(scripts).filter(([, command]) => FOREIGN_COMMAND.test(command)).map(([name]) => name);

test("RH-8: the foreign-manager matcher catches chained and bare commands", () => {
  const foreign = {
    "chained-and": "bun run prepare && npm run build",
    "chained-or": "bun run prepare || yarn build",
    "chained-semicolon": "bun run prepare; pnpm build",
    "piped": "bun run prepare | npm run build",
    "bare": "npm",
    "leading": "npm run build",
    "newline": "bun run prepare\nnpm run build",
  };
  expect(foreignScripts(foreign)).toEqual(Object.keys(foreign));
  const bunOnly = {
    "bun": "bun run build && bun test",
    "bun-newline": "bun run build\nbun test",
    "names-only": "echo npm pnpm yarn",
    "similar-name": "bunx npm-viewer check",
  };
  expect(foreignScripts(bunOnly)).toEqual([]);
});
test("RH-9: the staging payload packs through its Bun lifecycle without a registry upload", () => {
  const staging = resolve(root, "packages/openclaw-anima-adapter/dist-publish/@anima/openclaw-adapter");
  const pack = (withDist: boolean) => {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "hygiene-pack-"));
    cpSync(staging, dir, { recursive: true });
    if (withDist) {
      mkdirSync(join(dir, "dist"), { recursive: true });
      writeFileSync(join(dir, "dist/index.js"), "export {};\n");
    }
    const packed = Bun.spawnSync(["bun", "pm", "pack"], { cwd: dir, env: { ...process.env, BUN_INSTALL_CACHE_DIR: join(dir, ".cache") } });
    const output = packed.stdout.toString() + packed.stderr.toString();
    const archive = existsSync(join(dir, "anima-openclaw-adapter-0.1.0.tgz"));
    rmSync(dir, { recursive: true, force: true });
    return { exitCode: packed.exitCode, output, archive };
  };
  // blame: a pre-built dist/ copied into the staging folder is what makes the payload publishable.
  const built = pack(true);
  expect(built.exitCode).toBe(0);
  expect(built.archive).toBe(true);
  expect(built.output).toContain("dist/index.js");
  // blame: the same lifecycle refuses to pack a staging folder without the built dist/.
  const unbuilt = pack(false);
  expect(unbuilt.exitCode).not.toBe(0);
  expect(unbuilt.archive).toBe(false);
  expect(unbuilt.output).toContain('script "prepack" exited with code 1');
});
test("RH-10: the staging folder documents its pre-built release prerequisite", () => {
  const dir = "packages/openclaw-anima-adapter/dist-publish";
  const doc = readFileSync(resolve(root, dir, "README.md"), "utf8");
  expect(doc).toMatch(/bun run --cwd packages\/openclaw-anima-adapter build/);
  expect(doc).toMatch(/bun publish/);
  expect(doc).toMatch(/dry run/);
  const manifest = JSON.parse(readFileSync(resolve(root, dir, "@anima/openclaw-adapter/package.json"), "utf8"));
  expect(manifest.private).toBeUndefined();
  expect(manifest.scripts.build).toBeUndefined();
  expect(manifest.scripts.prepack).toContain("dist/index.js");
});
