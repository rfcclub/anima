import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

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
// RH-7 matcher: split a script on shell separators (&&, ||, ;, &, |, newline,
// command substitution $( and backtick) and ask whether any segment *executes*
// a foreign package manager. Leading wrappers that still run their argument,
// shell -c launchers (sh, bash, zsh, dash), and `VAR=value` assignments are
// peeled off first: `(npm run build)`, `env CI=1 pnpm build`, `exec yarn build`,
// `NODE_ENV=production npm run build`, `sh -c 'npm ci'`, `$(npm run build)`
// and `bun test & npm run build` all run npm/pnpm/yarn, while
// `echo npm pnpm yarn`, `sh -c 'echo npm pnpm yarn'` and `bunx npm-viewer` do not.
const FOREIGN_MANAGERS = new Set(["npm", "pnpm", "yarn"]);
const FOREIGN_WRAPPERS = new Set(["env", "exec", "command", "sudo", "nohup", "time"]);
const SHELL_WRAPPERS = new Set(["sh", "bash", "zsh", "dash"]);
const SHELL_COMMAND_FLAG = /^-[a-zA-Z]*c[a-zA-Z]*$/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const FOREIGN_COMMAND = /&&|\|\||[;&|\n\r]|\$\(|`/;
const basename = (token: string) => token.slice(token.lastIndexOf("/") + 1);
const stripOuterQuotes = (value: string) =>
  value.length >= 2 &&
  ((value.startsWith("'") && value.endsWith("'")) ||
    (value.startsWith('"') && value.endsWith('"')))
    ? value.slice(1, -1)
    : value;
const extractShellScript = (raw: string): string => {
  if (raw.startsWith("'") || raw.startsWith('"')) {
    const end = raw.indexOf(raw[0]!, 1);
    return end > 0 ? raw.slice(1, end) : raw.slice(1);
  }
  return raw;
};
const commandRuns = (command: string): boolean =>
  command.split(FOREIGN_COMMAND).some(segmentRuns);
const segmentRuns = (segment: string): boolean => {
  const tokens = segment
    .split(/\s+/)
    .map(token => token.replace(/^\(+/, "").replace(/\)+$/, ""))
    .filter(Boolean);
  let sawWrapper = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = stripOuterQuotes(tokens[i]!);
    if (ASSIGNMENT.test(token)) continue;
    const name = basename(token);
    if (FOREIGN_WRAPPERS.has(name)) {
      sawWrapper = true;
      continue;
    }
    if (SHELL_WRAPPERS.has(name)) {
      const flagIndex = tokens.findIndex((t, idx) => idx > i && SHELL_COMMAND_FLAG.test(t));
      if (flagIndex === -1) return false;
      const inner = extractShellScript(tokens.slice(flagIndex + 1).join(" "));
      return commandRuns(inner);
    }
    if (token.startsWith("-")) continue;
    if (FOREIGN_MANAGERS.has(name)) return true;
    if (!sawWrapper) return false;
  }
  return false;
};
const foreignScripts = (scripts: Record<string, string>) =>
  Object.entries(scripts)
    .filter(([, command]) => commandRuns(command))
    .map(([name]) => name);

test("RH-7: only Bun remains the package manager of record", () => {
  const paths = tracked();
  expect(paths.filter(p => /(?:^|\/)pnpm-workspace\.ya?ml$/.test(p))).toEqual([]);
  const manifests = paths.filter(p => /(?:^|\/)package\.json$/.test(p));
  const foreign = manifests.flatMap(p => {
    const scripts: Record<string, string> = JSON.parse(readFileSync(resolve(root, p), "utf8")).scripts ?? {};
    return foreignScripts(scripts).map(name => `${p}:${name}`);
  });
  expect(foreign).toEqual([]);
});

test("RH-8: the foreign-manager matcher catches chained and bare commands", () => {
  const foreign = {
    "chained-and": "bun run prepare && npm run build",
    "chained-or": "bun run prepare || yarn build",
    "chained-semicolon": "bun run prepare; pnpm build",
    "chained-publish": "bun run build && npm publish",
    "chained-cd": "cd x && yarn build",
    "piped": "bun run prepare | npm run build",
    "bare": "npm",
    "leading": "npm run build",
    "newline": "bun run prepare\nnpm run build",
    // blame: a subshell or a launcher prefix still runs the foreign manager.
    "subshell": "bun run prepare && (npm run build)",
    "subshell-spaced": "bun run prepare && ( npm run build )",
    "env-prefix": "bun run prepare && env npm run build",
    "env-assignment": "bun test; env CI=1 pnpm run build",
    "exec-prefix": "bun run prepare || exec yarn build",
    "variable-prefix": "bun test && NODE_ENV=production npm run build",
    // blame: wrapper *arguments* must not hide the foreign manager behind them.
    "env-unset": "env -u FOO npm run build",
    "sudo-user": "sudo -u root yarn build",
    "env-argument-chained": "bun run prepare && env -u FOO npm run build",
    "sudo-argument-chained": "bun run prepare || sudo -u root yarn build",
    // blame: shell -c wrappers, command substitutions, and background & still run the foreign manager.
    "sh-c": "sh -c 'npm ci'",
    "bash-lc": 'bash -lc "pnpm exec tsc"',
    "cmd-sub": "$(npm run build)",
    "backtick": "`npm run build`",
    "background-and": "bun test & npm run build",
    "sh-c-chained": "sh -c 'bun test && npm ci'",
    "sh-c-followed-and": "sh -c 'npm ci && bun test'",
    "zsh-c": "zsh -c 'yarn build'",
    "dash-c": "dash -c 'pnpm build'",
  };
  expect(foreignScripts(foreign)).toEqual(Object.keys(foreign));
  const bunOnly = {
    "bun": "bun run build && bun test",
    "bun-newline": "bun run build\nbun test",
    "names-only": "echo npm pnpm yarn",
    "sh-echo": "sh -c 'echo npm pnpm yarn'",
    "sh-echo-and": "sh -c 'echo npm && bun test'",
    "similar-name": "bunx npm-viewer check",
    "assignment-value": "NPM_CONFIG=1 bun run build && REVIEW=pnpm bun test",
  };
  expect(foreignScripts(bunOnly)).toEqual([]);
});
const listArchiveEntries = (archivePath: string): string[] => {
  const listed = Bun.spawnSync(["tar", "-tzf", archivePath]);
  expect(listed.exitCode).toBe(0);
  return listed.stdout
    .toString()
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
};

test("RH-9: both staging payloads pack through their Bun lifecycle without a registry upload", () => {
  const stagingRoot = resolve(root, "packages/openclaw-anima-adapter/dist-publish/@anima");
  const pack = (pkg: string, withDist: boolean) => {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "hygiene-pack-"));
    try {
      // The staging folders are tracked as manifests only; a copied dist/ is a
      // local release artefact that may be sitting in the working tree after a
      // release. Copy just the manifest, so the unbuilt case is unbuilt by
      // construction instead of depending on the checkout's current state.
      cpSync(join(stagingRoot, pkg, "package.json"), join(dir, "package.json"));
      if (withDist) {
        mkdirSync(join(dir, "dist"), { recursive: true });
        writeFileSync(join(dir, "dist/index.js"), "export {};\n");
      }
      const packed = Bun.spawnSync(["bun", "pm", "pack"], { cwd: dir, env: { ...process.env, BUN_INSTALL_CACHE_DIR: join(dir, ".cache") } });
      const output = packed.stdout.toString() + packed.stderr.toString();
      const archiveName = readdirSync(dir).find(entry => entry.endsWith(".tgz"));
      const entries = archiveName ? listArchiveEntries(join(dir, archiveName)) : [];
      return { exitCode: packed.exitCode, output, archive: archiveName !== undefined, entries };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  for (const pkg of ["context-engine", "openclaw-adapter"]) {
    // blame: a pre-built dist/ copied into a staging folder is what makes the payload publishable.
    const built = pack(pkg, true);
    expect(built.exitCode).toBe(0);
    expect(built.archive).toBe(true);
    expect(built.entries).toContain("package/dist/index.js");
    // blame: the same lifecycle refuses to pack a staging folder without the built dist/.
    const unbuilt = pack(pkg, false);
    expect(unbuilt.exitCode).not.toBe(0);
    expect(unbuilt.archive).toBe(false);
    expect(unbuilt.output).toContain('script "prepack" exited with code 1');
  }
}, 15000);

test("RH-9 regression (#1108): tarball check catches a manifest that omits dist from files", () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "hygiene-pack-omit-dist-"));
  try {
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: "@anima/omit-dist-fixture",
        version: "0.0.1",
        files: ["src"],
        scripts: { prepack: "bun -e \"if (!require('node:fs').existsSync('dist/index.js')) process.exit(1)\"" },
      }),
    );
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src/a.js"), "export {};\n");
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "dist/index.js"), "export {};\n");
    const packed = Bun.spawnSync(["bun", "pm", "pack"], { cwd: dir, env: { ...process.env, BUN_INSTALL_CACHE_DIR: join(dir, ".cache") } });
    const output = packed.stdout.toString() + packed.stderr.toString();
    expect(packed.exitCode).toBe(0);
    // bun pm pack echoes the prepack command line verbatim, so checking output
    // for "dist/index.js" passes even when files omits dist.
    expect(output).toContain("dist/index.js");
    const archiveName = readdirSync(dir).find(entry => entry.endsWith(".tgz"));
    expect(archiveName).toBeDefined();
    const entries = listArchiveEntries(join(dir, archiveName!));
    expect(entries).toContain("package/src/a.js");
    expect(entries).not.toContain("package/dist/index.js");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("RH-11: the documented staging copy is repeatable and leaves no stale or nested dist", () => {
  const doc = readFileSync(resolve(root, "packages/openclaw-anima-adapter/dist-publish/README.md"), "utf8");
  const block = doc.split("```sh").slice(1).map(part => part.split("```")[0]!).find(part => part.includes("cp -r"));
  expect(block).toBeDefined();
  // Join backslash continuations so each copy is one shell command, then run
  // every documented step in order (the clean-up before each copy included).
  const commands = block!.replace(/\\\n\s*/g, " ").split("\n").map(line => line.trim())
    .filter(line => line.startsWith("cp -r") || line.startsWith("rm -rf"));
  expect(commands.filter(line => line.startsWith("rm -rf"))).toHaveLength(2);
  expect(commands.filter(line => line.startsWith("cp -r"))).toHaveLength(2);
  const scratch = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "hygiene-staging-copy-"));
  try {
    const pairs = [
      ["packages/context-engine/dist", "packages/openclaw-anima-adapter/dist-publish/@anima/context-engine/dist"],
      ["packages/openclaw-anima-adapter/dist", "packages/openclaw-anima-adapter/dist-publish/@anima/openclaw-adapter/dist"],
    ];
    for (const [source, target] of pairs) {
      mkdirSync(join(scratch, source), { recursive: true });
      mkdirSync(dirname(join(scratch, target)), { recursive: true });
      writeFileSync(join(scratch, source, "index.js"), "export {};\n");
      writeFileSync(join(scratch, source, "stale.js"), "// stale\n");
    }
    const copy = () => commands.forEach(command => execFileSync("bash", ["-c", command], { cwd: scratch, stdio: "pipe" }));
    copy();
    // Second run after the build drops a file the first run had copied: a clean
    // copy must not keep the stale module nor nest a dist/dist directory.
    for (const [source] of pairs) {
      rmSync(join(scratch, source, "stale.js"));
      writeFileSync(join(scratch, source, "fresh.js"), "// fresh\n");
    }
    copy();
    for (const [source, target] of pairs) {
      expect(readFileSync(join(scratch, target, "index.js"), "utf8")).toBe("export {};\n");
      expect(existsSync(join(scratch, target, "fresh.js"))).toBe(true);
      expect(existsSync(join(scratch, target, "stale.js"))).toBe(false);
      expect(existsSync(join(scratch, target, "dist"))).toBe(false);
      expect(dirname(join(scratch, target, "index.js"))).toBe(join(scratch, target));
      expect(existsSync(join(scratch, source, "index.js"))).toBe(true);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
test("RH-10: the staging folder documents its pre-built release prerequisite", () => {
  const dir = "packages/openclaw-anima-adapter/dist-publish";
  const doc = readFileSync(resolve(root, dir, "README.md"), "utf8");
  expect(doc).toMatch(/bun run --cwd packages\/context-engine build/);
  expect(doc).toMatch(/bun run --cwd packages\/openclaw-anima-adapter build/);
  expect(doc).toMatch(/bun publish/);
  expect(doc).toMatch(/dry run/);
  // blame: every staged payload must carry the guard, not just the adapter:
  // an unguarded context-engine staging folder packs an empty tarball.
  for (const name of ["context-engine", "openclaw-adapter"]) {
    const manifest = JSON.parse(readFileSync(resolve(root, dir, "@anima", name, "package.json"), "utf8"));
    expect(manifest.private).toBeUndefined();
    expect(manifest.scripts.build).toBeUndefined();
    expect(manifest.scripts.prepack).toContain("dist/index.js");
  }
});
test("RH-12: the packed adapter resolves @anima/context-engine without consumer overrides", async () => {
  // blame: the staging manifests are hand-maintained, and a published adapter
  // must declare a registry range rather than a relative file: path. Packing
  // both staging folders and installing only the adapter tarball against a
  // loopback registry with no consumer overrides proves the published shape
  // resolves and loads @anima/context-engine at runtime.
  const stagingRoot = resolve(root, "packages/openclaw-anima-adapter/dist-publish/@anima");
  const scratch = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "hygiene-install-"));
  let server: ReturnType<typeof Bun.serve> | undefined;
  try {
    const fixtures: Record<string, string> = {
      "context-engine": 'export const marker = "ok";\n',
      "openclaw-adapter": 'import { marker } from "@anima/context-engine";\nexport const loaded = marker;\n',
    };
    const tarballs: string[] = [];
    for (const pkg of ["context-engine", "openclaw-adapter"]) {
      const dir = join(scratch, "pack", pkg);
      mkdirSync(dir, { recursive: true });
      cpSync(join(stagingRoot, pkg, "package.json"), join(dir, "package.json"));
      mkdirSync(join(dir, "dist"), { recursive: true });
      writeFileSync(join(dir, "dist/index.js"), fixtures[pkg]!);
      const packed = Bun.spawnSync(["bun", "pm", "pack"], { cwd: dir, env: { ...process.env, BUN_INSTALL_CACHE_DIR: join(scratch, ".cache") } });
      expect(packed.exitCode).toBe(0);
      const tarball = readdirSync(dir).find(entry => entry.endsWith(".tgz"));
      expect(tarball).toBeDefined();
      tarballs.push(join(dir, tarball!));
    }
    const contextEngineBytes = readFileSync(tarballs[0]!);
    const shasum = createHash("sha1").update(contextEngineBytes).digest("hex");
    const tarballPath = "/@anima/context-engine/-/context-engine-0.1.0.tgz";
    const requestedPaths: string[] = [];
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const pathname = new URL(req.url).pathname;
        requestedPaths.push(pathname);
        const normalized = pathname.toLowerCase();
        if (normalized === "/@anima%2fcontext-engine" || normalized === "/@anima/context-engine") {
          return Response.json({
            name: "@anima/context-engine",
            "dist-tags": { latest: "0.1.0" },
            versions: {
              "0.1.0": {
                name: "@anima/context-engine",
                version: "0.1.0",
                type: "module",
                main: "dist/index.js",
                types: "dist/index.d.ts",
                dist: {
                  tarball: `http://127.0.0.1:${server!.port}${tarballPath}`,
                  shasum,
                },
              },
            },
          });
        }
        if (pathname === tarballPath) {
          return new Response(contextEngineBytes, {
            headers: { "content-type": "application/gzip" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    const registryUrl = `http://127.0.0.1:${server.port}`;
    const consumer = join(scratch, "consumer");
    mkdirSync(consumer, { recursive: true });
    writeFileSync(join(consumer, "package.json"), JSON.stringify({
      name: "consumer",
      private: true,
    }));
    const proc = Bun.spawn(["bun", "add", tarballs[1]!], {
      cwd: consumer,
      env: {
        ...process.env,
        BUN_INSTALL_CACHE_DIR: join(scratch, ".cache"),
        npm_config_registry: registryUrl,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const output = stdout + stderr;
    expect(output).not.toContain("FailedToOpenSocket");
    expect(output).not.toContain("registry.npmjs.org");
    expect(exitCode).toBe(0);
    expect(requestedPaths).toContain(tarballPath);
    const installed = join(consumer, "node_modules/@anima");
    expect(readdirSync(installed).sort()).toEqual(["context-engine", "openclaw-adapter"]);
    expect(existsSync(join(installed, "openclaw-adapter/dist/index.js"))).toBe(true);
    expect(existsSync(join(installed, "context-engine/dist/index.js"))).toBe(true);
    expect(JSON.parse(readFileSync(join(installed, "openclaw-adapter/package.json"), "utf8")).dependencies)
      .toEqual({ "@anima/context-engine": "^0.1.0" });
    const runtime = Bun.spawn(
      ["bun", "-e", "import { loaded } from '@anima/openclaw-adapter'; console.log(loaded);"],
      { cwd: consumer, stdout: "pipe", stderr: "pipe" },
    );
    const [runtimeOut, runtimeErr, runtimeExit] = await Promise.all([
      new Response(runtime.stdout).text(),
      new Response(runtime.stderr).text(),
      runtime.exited,
    ]);
    expect(runtimeExit, runtimeErr).toBe(0);
    expect(runtimeOut.trim()).toBe("ok");
  } finally {
    server?.stop(true);
    rmSync(scratch, { recursive: true, force: true });
  }
}, 15000);
