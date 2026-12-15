/**
 * anima #273: the `exec` tool as the work session offers it. These tests cover the wiring around the kernel — the
 * tool is offered only when the operator turned it on and this runtime can host it, each nested call runs the direct
 * tool path and is recorded with its parent script, and the guest cannot reach a tool the session did not grant.
 *
 * The runner itself is covered in `exec-tool.test.ts`; here the work tools are the subject. The behavioural cases
 * need psychoscript and the TypeScript compiler, so they are skipped with a printed reason where either is missing.
 */

import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkTools, type WorkTools } from "../../src/work/tools";
import { execRuntimeProblem } from "../../src/codemode/exec";

const havePsychoscript = existsSync(new URL("../../node_modules/psychoscript/package.json", import.meta.url));
const haveTypescript = existsSync(new URL("../../node_modules/typescript/package.json", import.meta.url));
const canRun = havePsychoscript && haveTypescript;
const why = !havePsychoscript
  ? "psychoscript is not installed"
  : !haveTypescript
    ? "the TypeScript compiler is not installed"
    : null;
if (why) console.warn(`exec work-tool tests skipped: ${why}`);
/*
 * The behavioural cases go through `createWorkTools`, whose gate refuses a direct `exec` call on a host that cannot run
 * it (Bun 1.4+, the guest entry, the compiler). So they run only where `execRuntimeProblem` reports no problem; the
 * kernel's own behaviour is covered on any host by `exec-tool.test.ts`, which calls `runExec` directly.
 */
const liveRuntime = canRun && execRuntimeProblem() === null;

interface Fixture {
  root: string;
  tree: string;
  tmp: string;
  home: string;
  /** A stand-in for sandbox-exec: strip the profile and run the command as-is. */
  shim: string;
  cleanup(): void;
}

function fixture(): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "exec-work-tools-")));
  const tree = join(root, "tree");
  for (const dir of [tree, join(root, "tmp"), join(root, "home")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(tree, "a.txt"), "alpha\n");
  const shim = join(root, "no-sbx.sh");
  writeFileSync(shim, "#!/bin/sh\nshift 2\nexec \"$@\"\n");
  chmodSync(shim, 0o755);
  return { root, tree, tmp: join(root, "tmp"), home: join(root, "home"), shim, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function toolsFor(fx: Fixture, overrides: { exec?: { enabled: boolean } } = {}): WorkTools {
  return createWorkTools({
    root: fx.root, tree: fx.tree, tmp: fx.tmp, home: fx.home, denyReadRoots: [],
    perCallMs: 10_000, parentEnv: { PATH: process.env.PATH }, binary: fx.shim,
    ...(overrides.exec ? { exec: overrides.exec } : {}),
  });
}

const call = (script: string) => ({ id: "e", name: "exec", arguments: JSON.stringify({ script }) });

describe("offering the tool", () => {
  test("[AC-1] off by default: the tool list is unchanged and a direct call is refused", async () => {
    const fx = fixture();
    const tools = toolsFor(fx);
    try {
      expect(tools.definitions.map((d) => d.name)).toEqual(["bash", "read", "write", "edit"]);
      const out = await tools.execute(call("return 1"));
      expect(out).toContain("unknown tool exec");
    } finally {
      await tools.stopAll();
      fx.cleanup();
    }
  });

  test("[AC-1] enabled but unhostable: a direct call is refused as unknown, not run, and no script starts", async () => {
    const problem = execRuntimeProblem();
    if (problem === null) return; // this host can run it; the refusal-below-1.4 case is covered by the next test
    const fx = fixture();
    const tools = toolsFor(fx, { exec: { enabled: true } });
    try {
      // The tool is absent from the list and the same gate refuses the call the model still sends, so an enabled-but-
      // unsupported host never starts a guest: "a direct call is refused" is the spec's wording.
      expect(tools.definitions.map((d) => d.name)).toEqual(["bash", "read", "write", "edit"]);
      const out = await tools.execute(call("return 1"));
      expect(out).toContain("unknown tool exec");
    } finally {
      await tools.stopAll();
      fx.cleanup();
    }
  });

  test("[AC-1] when enabled but this runtime cannot host it, the list is unchanged and one line says why", () => {
    const fx = fixture();
    const lines: string[] = [];
    const tools = createWorkTools({
      root: fx.root, tree: fx.tree, tmp: fx.tmp, home: fx.home, denyReadRoots: [],
      perCallMs: 10_000, parentEnv: { PATH: process.env.PATH }, binary: fx.shim,
      exec: { enabled: true }, logLine: (line) => lines.push(line),
    });
    try {
      const offered = tools.definitions.some((d) => d.name === "exec");
      if (execRuntimeProblem() === null) {
        // On a host that can run it, the definition is present and the surface is the granted functions.
        expect(offered).toBe(true);
        const definition = tools.definitions.find((d) => d.name === "exec")!;
        expect(definition.description).toContain("tools.read(");
        expect(definition.description).toContain("tools.bash(");
        expect(definition.description).not.toContain("tools.publish(");
      } else {
        expect(offered).toBe(false);
        expect(lines.some((line) => line.includes("not offered"))).toBe(true);
      }
    } finally {
      void tools.stopAll();
      fx.cleanup();
    }
  });
});

const live = liveRuntime ? describe : describe.skip;

live("a script inside the work session", () => {
  test("[AC-2] each nested call runs the direct tool path and is recorded with its parent script", async () => {
    const fx = fixture();
    const steps: Array<{ index: number; tool: string; ok: boolean }> = [];
    const commands: string[] = [];
    const tools = createWorkTools({
      root: fx.root, tree: fx.tree, tmp: fx.tmp, home: fx.home, denyReadRoots: [],
      perCallMs: 10_000, parentEnv: { PATH: process.env.PATH }, binary: fx.shim,
      exec: { enabled: true },
      execStep: (record) => steps.push({ index: record.index, tool: record.tool, ok: record.ok }),
      logCommand: (record) => commands.push(record.command),
    });
    try {
      const out = await tools.execute(call([
        "const a = await tools.read({ path: 'a.txt' })",
        "const w = await tools.write({ path: 'b.txt', content: 'beta' })",
        "return { text: a.text.trim(), wrote: w.ok }",
      ].join("\n")));
      const parsed = JSON.parse(out) as { ok: boolean; result: unknown; calls: Array<{ tool: string }> };
      expect(parsed.ok).toBe(true);
      expect(parsed.result).toEqual({ text: "alpha", wrote: true });
      expect(parsed.calls.map((c) => c.tool)).toEqual(["read", "write"]);
      // The host's audit hook saw both calls, and the command log names them under the parent script.
      expect(steps.map((s) => s.tool)).toEqual(["read", "write"]);
      expect(commands.some((command) => command.startsWith("exec:1 read"))).toBe(true);
      expect(readFileSync(join(fx.tree, "b.txt"), "utf-8")).toBe("beta");
    } finally {
      await tools.stopAll();
      fx.cleanup();
    }
  }, 30_000);

  test("[AC-4] a tool the session does not grant is a type error and nothing runs", async () => {
    const fx = fixture();
    const steps: number[] = [];
    const tools = createWorkTools({
      root: fx.root, tree: fx.tree, tmp: fx.tmp, home: fx.home, denyReadRoots: [],
      perCallMs: 10_000, parentEnv: { PATH: process.env.PATH }, binary: fx.shim,
      exec: { enabled: true }, execStep: (record) => steps.push(record.index),
    });
    try {
      const out = await tools.execute(call("return await tools.publish({ action: 'push' })"));
      const parsed = JSON.parse(out) as { ok: boolean; error: string };
      expect(parsed.ok).toBe(false);
      expect(parsed.error).toContain("type error");
      expect(steps).toEqual([]);
    } finally {
      await tools.stopAll();
      fx.cleanup();
    }
  });
});
