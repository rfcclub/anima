/**
 * anima #273: the `exec` tool. One short TypeScript script, type-checked before anything runs, executed on the
 * confined interpreter psychoscript in a supervised child, with every inner call going through the same direct tool
 * path.
 *
 * The behavioural tests need psychoscript and the TypeScript compiler, so they are skipped with a printed reason
 * where either is missing. They also run on a Bun release below the supported 1.4 with a note: the tool itself is not
 * offered there, but the behaviour under test is the interpreter's, and this keeps the suite useful on older hosts.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EXEC_TOOL,
  MAX_INNER_CALLS,
  atLeast,
  execConfigFromEnv,
  execDefinition,
  execRuntimeProblem,
  formatExecResult,
  runExec,
  type ExecCallRecord,
  type ExecResult,
  type ExecToolGrant,
  type RunExecOptions,
} from "../../src/codemode/exec";

const havePsychoscript = existsSync(new URL("../../node_modules/psychoscript/package.json", import.meta.url));
const haveTypescript = existsSync(new URL("../../node_modules/typescript/package.json", import.meta.url));
const canRun = havePsychoscript && haveTypescript;
const why = !havePsychoscript
  ? "psychoscript is not installed"
  : !haveTypescript
    ? "the TypeScript compiler is not installed"
    : null;
if (why) console.warn(`exec tool tests skipped: ${why}`);
else if (!atLeast(Bun.version)) console.warn(`exec tool tests run on Bun ${Bun.version}, below the supported 1.4`);
const live = canRun ? describe : describe.skip;

interface Fixture {
  root: string;
  tree: string;
  tmp: string;
  home: string;
  cleanup(): void;
}

function fixture(): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "exec-tool-")));
  const tree = join(root, "tree");
  for (const dir of [tree, join(root, "tmp"), join(root, "home")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(tree, "a.txt"), "alpha\n");
  writeFileSync(join(tree, "b.txt"), "beta\n");
  return { root, tree, tmp: join(root, "tmp"), home: join(root, "home"), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** A grant that answers with the file's text, like the direct `read` it stands for. */
function readGrant(fx: Fixture, seen: Array<{ name: string; args: Record<string, unknown> }>): ExecToolGrant {
  return {
    signature: { name: "read", description: "Read a file.", parameters: "{ path: string }" },
    call: async (args) => {
      seen.push({ name: "read", args });
      const path = String(args.path);
      if (path.includes("..") || path.startsWith("/")) return { text: `Error: refused: ${path}`, ok: false };
      try {
        return { text: readFileSync(join(fx.tree, path), "utf-8"), ok: true };
      } catch (error) {
        return { text: `Error: ${error instanceof Error ? error.message : String(error)}`, ok: false };
      }
    },
  };
}

/** A second grant, so a script can show that calls are recorded in order under their own names. */
function echoGrant(seen: Array<{ name: string; args: Record<string, unknown> }>): ExecToolGrant {
  return {
    signature: { name: "echo", description: "Return the text given.", parameters: "{ text: string }" },
    call: async (args) => {
      seen.push({ name: "echo", args });
      return { text: String(args.text), ok: true };
    },
  };
}

interface Run {
  parsed: ExecResult;
  seen: Array<{ name: string; args: Record<string, unknown> }>;
  recorded: ExecCallRecord[];
}

/** Run one script against the fixture grants, on this host's plain argv (the sandbox is proven separately). */
async function run(script: string, extra: Partial<RunExecOptions> = {}): Promise<Run> {
  const fx = (extra as { fixture?: Fixture }).fixture ?? fixture();
  const seen: Array<{ name: string; args: Record<string, unknown> }> = [];
  const recorded: ExecCallRecord[] = [];
  const result = await runExec({
    script,
    grants: [readGrant(fx, seen), echoGrant(seen)],
    config: { enabled: true, timeoutMs: 10_000 },
    root: fx.root,
    tree: fx.tree,
    tmp: fx.tmp,
    home: fx.home,
    parentEnv: { PATH: process.env.PATH },
    spawnArgv: (argv) => argv,
    onCall: (record) => recorded.push(record),
    ...extra,
  } as RunExecOptions);
  return { parsed: JSON.parse(formatExecResult(result)) as ExecResult, seen, recorded };
}

describe("the switch", () => {
  test("[AC-1] the tool is off unless the operator turns it on", () => {
    expect(execConfigFromEnv({})).toBeUndefined();
    expect(execConfigFromEnv({ ANIMA_WORK_EXEC: "0" })).toBeUndefined();
    expect(execConfigFromEnv({ ANIMA_WORK_EXEC: "1" })).toEqual({ enabled: true });
    expect(execConfigFromEnv({ ANIMA_WORK_EXEC: "true" })).toEqual({ enabled: true });
  });

  test("[AC-1] an old runtime, or a missing guest entry, makes the tool unavailable with a reason", () => {
    expect(atLeast("1.4.4")).toBe(true);
    expect(atLeast("1.10.0")).toBe(true);
    expect(atLeast("1.3.14")).toBe(false);
    expect(execRuntimeProblem("1.3.14")).toContain("Bun 1.4");
  });

  test("[AC-1] the definition names exactly the granted functions and asks for one script", () => {
    const grants: ExecToolGrant[] = [
      { signature: { name: "read", description: "Read a file.", parameters: "{ path: string }" }, call: async () => ({ text: "", ok: true }) },
      { signature: { name: "edit", description: "Replace text.", parameters: "{ path: string; old_string: string; new_string: string }" }, call: async () => ({ text: "", ok: true }) },
    ];
    const definition = execDefinition(grants);
    expect(definition.name).toBe(EXEC_TOOL);
    expect((definition.parameters as { required: string[] }).required).toEqual(["script"]);
    expect(definition.description).toContain("tools.read(");
    expect(definition.description).toContain("tools.edit(");
    expect(definition.description).not.toContain("tools.bash(");
    expect(definition.description).toContain("type-checked");
  });
});

live("a script, type-checked and run in one call", () => {
  test("[AC-2] several calls run in one exec and come back as one structured result", async () => {
    const out = await run(
      [
        "const [a, b] = await Promise.all([tools.read({ path: 'a.txt' }), tools.read({ path: 'b.txt' })])",
        "return { first: a.text.trim(), second: b.text.trim(), both: a.ok && b.ok }",
      ].join("\n"),
    );
    expect(out.parsed.ok).toBe(true);
    expect(out.parsed.result).toEqual({ first: "alpha", second: "beta", both: true });
    expect(out.seen.map((call) => call.args.path)).toEqual(["a.txt", "b.txt"]);
  });

  test("[AC-2] every call is recorded in order, with its parent script", async () => {
    const out = await run(
      [
        "const a = await tools.read({ path: 'a.txt' })",
        "const e = await tools.echo({ text: 'two' })",
        "return [a.ok, e.text]",
      ].join("\n"),
    );
    expect(out.parsed.ok).toBe(true);
    expect(out.parsed.calls.map((call) => [call.index, call.tool, call.ok])).toEqual([[1, "read", true], [2, "echo", true]]);
    // The host's audit hook saw the same calls, before the guest read the answers.
    expect(out.recorded.map((call) => call.tool)).toEqual(["read", "echo"]);
  });

  test("[AC-3] a type error is reported and nothing runs", async () => {
    const out = await run(
      [
        "const name: number = 'not a number'",
        "return await tools.read({ path: 'a.txt' })",
      ].join("\n"),
    );
    expect(out.parsed.ok).toBe(false);
    expect(out.parsed.error).toContain("type error");
    expect(out.seen).toEqual([]);
    expect(out.parsed.calls).toEqual([]);
  });

  test("[AC-3] a wrong argument type is a type error, not a failed call", async () => {
    const out = await run("return await tools.read({ path: 41 })");
    expect(out.parsed.ok).toBe(false);
    expect(out.parsed.error).toContain("type error");
    expect(out.seen).toEqual([]);
  });

  test("[AC-4] an ambient file, network or process name is a type error, so nothing runs", async () => {
    // These names are not granted, so the checker refuses them before the guest exists. That is the first of two
    // layers: the qualification suite pins that the guest itself has no such globals either.
    const scripts = [
      "return await Bun.file('/etc/hosts').text()",
      "return await fetch('http://127.0.0.1:9/')",
      "return require('fs').readFileSync('/etc/hosts', 'utf8')",
      "return Object.keys(process.env)",
      "return await import('node:child_process')",
    ];
    for (const script of scripts) {
      const out = await run(script);
      expect(out.parsed.ok).toBe(false);
      expect(out.parsed.error).toContain("type error");
      expect(out.seen).toEqual([]);
    }
  });

  test("[AC-4] dynamic code is refused by the guest, and the refusal reaches the model", async () => {
    // `eval` and the `Function` constructor are in the language's own lib, so they type-check; the interpreter is what
    // refuses them, and nothing else runs in the guest either.
    for (const script of ["return eval('1 + 1')", "return new Function('return 1')()"]) {
      const out = await run(script);
      expect(out.parsed.ok).toBe(false);
      expect(out.parsed.error).toMatch(/eval|Function constructor/i);
      expect(out.seen).toEqual([]);
    }
  });

  test("[AC-5] a refused call is a value the script sees, not a thrown error", async () => {
    const out = await run(
      [
        "const r = await tools.read({ path: '../outside.txt' })",
        "return r.ok ? 'leaked' : r.text",
      ].join("\n"),
    );
    expect(out.parsed.ok).toBe(true);
    expect(out.parsed.result).toBe("Error: refused: ../outside.txt");
    expect(out.parsed.calls[0]).toMatchObject({ index: 1, tool: "read", ok: false });
  });

  test("[AC-6] a script that exceeds its deadline is stopped and its output so far survives", async () => {
    const out = await run(
      [
        "console.log('first step')",
        "await tools.read({ path: 'a.txt' })",
        "for (;;) {}",
      ].join("\n"),
      { config: { enabled: true, timeoutMs: 4_000 } },
    );
    expect(out.parsed.ok).toBe(false);
    expect(out.parsed.stopped).toBe("timeout");
    expect(out.parsed.logs).toContain("first step");
    expect(out.parsed.calls).toHaveLength(1);
  });

  test("[AC-6] a grant that never answers does not outlive the deadline", async () => {
    const fx = fixture();
    try {
      const hung: ExecToolGrant = {
        signature: { name: "read", description: "Never answers.", parameters: "{ path: string }" },
        call: () => new Promise(() => {}),
      };
      const result = await runExec({
        script: "const r = await tools.read({ path: 'a.txt' })\nreturn r.ok",
        grants: [hung],
        config: { enabled: true, timeoutMs: 3_000 },
        root: fx.root, tree: fx.tree, tmp: fx.tmp, home: fx.home,
        parentEnv: { PATH: process.env.PATH },
        spawnArgv: (argv) => argv,
      });
      expect(result.ok).toBe(false);
      expect(result.stopped).toBe("timeout");
    } finally {
      fx.cleanup();
    }
  }, 20_000);

  test("[AC-6] a cancel signal stops the run", async () => {
    const controller = new AbortController();
    const finish = setTimeout(() => controller.abort(), 1_500);
    try {
      const out = await run("for (;;) {}", { signal: controller.signal, config: { enabled: true, timeoutMs: 30_000 } });
      expect(out.parsed.stopped).toBe("aborted");
      expect(out.parsed.ok).toBe(false);
    } finally {
      clearTimeout(finish);
    }
  }, 20_000);

  test("[AC-7] more inner calls than the limit stops the run", async () => {
    const out = await run(
      `for (let i = 0; i < ${MAX_INNER_CALLS + 5}; i += 1) await tools.echo({ text: 'x' })\nreturn 'done'`,
      { config: { enabled: true, maxInnerCalls: 3 } },
    );
    expect(out.parsed.ok).toBe(false);
    expect(out.parsed.error).toContain("limit of 3");
    expect(out.parsed.result).toBeUndefined();
  }, 20_000);

  test("[AC-7] the script's own failure is reported with its message", async () => {
    const out = await run("throw new Error('deliberate failure')");
    expect(out.parsed.ok).toBe(false);
    expect(out.parsed.stopped).toBe("error");
    expect(out.parsed.error).toContain("deliberate failure");
  });

  test("[AC-2] TypeScript annotations are erased, so a type-checked script actually runs", async () => {
    // The guest parses plain JavaScript: an annotation that type-checks must not reach it, or a correct script would
    // fail to parse. The check is the same text, so the erasure changes nothing it accepted.
    const out = await run(
      [
        "interface Row { path: string }",
        "const row: Row = { path: 'a.txt' }",
        "const name: string = row.path",
        "return await tools.read({ path: name })",
      ].join("\n"),
    );
    expect(out.parsed.ok).toBe(true);
    expect((out.parsed.result as { text: string }).text.trim()).toBe("alpha");
  });

  test("[AC-6] an already-aborted signal stops the run without crashing", async () => {
    const controller = new AbortController();
    controller.abort();
    const out = await run("for (;;) {}", { signal: controller.signal, config: { enabled: true, timeoutMs: 30_000 } });
    expect(out.parsed.ok).toBe(false);
    expect(out.parsed.stopped).toBe("aborted");
  }, 20_000);

  test("[AC-6] console output and the abandoned call survive a deadline on an outstanding call", async () => {
    const fx = fixture();
    try {
      // Records what the host did to the call: a side effect observed here is one the real tool would have made.
      let outcome: "pending" | "finished" | "cancelled" = "pending";
      const seen: ExecCallRecord[] = [];
      const slow: ExecToolGrant = {
        signature: { name: "read", description: "Answers later than the deadline.", parameters: "{ path: string }" },
        // The signal is what lets the host cancel it: this stand-in records an abort, like the real path ending its child.
        call: (_args, signal) => new Promise((resolve) => {
          const done = setTimeout(() => { outcome = "finished"; resolve({ text: "late", ok: true }); }, 5_000);
          signal?.addEventListener("abort", () => { outcome = "cancelled"; clearTimeout(done); resolve({ text: "aborted", ok: false }); }, { once: true });
        }),
      };
      const result = await runExec({
        script: "console.log('before call')\nconst r = await tools.read({ path: 'a.txt' })\nreturn r.ok",
        grants: [slow],
        config: { enabled: true, timeoutMs: 3_000 },
        root: fx.root, tree: fx.tree, tmp: fx.tmp, home: fx.home,
        parentEnv: { PATH: process.env.PATH },
        spawnArgv: (argv) => argv,
        onCall: (record) => seen.push(record),
      });
      expect(result.ok).toBe(false);
      expect(result.stopped).toBe("timeout");
      // The console line made before the call is not lost with the process.
      expect(result.logs).toContain("before call");
      // The call is reported, in the trace and in the audit, so a retry does not silently apply it twice.
      expect(result.calls.map((c) => [c.tool, c.ok])).toEqual([["read", false]]);
      expect(seen.map((c) => c.tool)).toEqual(["read"]);
      // And it was cancelled rather than left to finish after the answer.
      expect(outcome).toBe("cancelled");
    } finally {
      fx.cleanup();
    }
  }, 20_000);

  test("[AC-6] the guest's console formats odd arguments instead of refusing them", async () => {
    // The console is defined in the script's own space, so a function, a nested object and a promise all print rather
    // than failing the way a value crossing to a host function would.
    const out = await run(
      [
        "console.log('nested', { a: [1, 2] }, () => 1)",
        "console.warn('careful')",
        "console.log('after', await Promise.resolve('value'))",
        "return 'ok'",
      ].join("\n"),
    );
    expect(out.parsed.ok).toBe(true);
    expect(out.parsed.logs).toContain("nested {\"a\":[1,2]} () => 1");
    expect(out.parsed.logs).toContain("[warn] careful");
    expect(out.parsed.logs).toContain("after value");
  }, 20_000);

  test("[AC-8] script bounds are refused before the guest starts", async () => {
    const empty = await run("   ");
    expect(empty.parsed.ok).toBe(false);
    expect(empty.parsed.error).toContain("empty");
    const long = await run(`return '${"x".repeat(21_000)}'`);
    expect(long.parsed.ok).toBe(false);
    expect(long.parsed.error).toContain("longer than");
  });
});
