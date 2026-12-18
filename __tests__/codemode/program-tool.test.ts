/**
 * anima #901: the `program` work tool. One model-written script on psychoscript, in a supervised child, with every
 * inner call running through the same direct tool path.
 *
 * Off unless the operator turns it on; the definition is absent when it is off. The rest needs psychoscript and Bun
 * 1.4, so it is skipped with a printed reason where either is missing (the repository pins 1.4.4 in `.bun-version`).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROGRAM_DEFINITION, atLeast, bounded, makeInbox, innerCallSignal, programConfigFromEnv, programRuntimeProblem } from "../../src/codemode/program";
import { createWorkTools, type WorkTools } from "../../src/work/tools";
import { SANDBOX_BINARY } from "../../src/work/sandbox";

const havePsychoscript = existsSync(new URL("../../node_modules/psychoscript/package.json", import.meta.url));
const runnable = havePsychoscript && atLeast(Bun.version) && existsSync(SANDBOX_BINARY);
const why = !havePsychoscript
  ? "psychoscript is not installed"
  : !atLeast(Bun.version)
    ? `psychoscript needs Bun 1.4 or newer (this runtime is ${Bun.version})`
    : `${SANDBOX_BINARY} is not present on this platform`;
if (!runnable) console.warn(`program tool tests skipped: ${why}`);
const live = runnable ? describe : describe.skip;

let base: string;
let root: string;
let tree: string;
let tools: WorkTools | undefined;
const lines: string[] = [];

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "work-program-")));
  root = join(base, "root");
  tree = join(root, "tree");
  for (const d of [tree, join(root, "tmp"), join(root, "home")]) mkdirSync(d, { recursive: true });
  lines.length = 0;
  tools = undefined;
});
afterEach(async () => {
  await tools?.stopAll();
  rmSync(base, { recursive: true, force: true });
});

const make = (program: { enabled: boolean } | undefined) => {
  tools = createWorkTools({
    root, tree, tmp: join(root, "tmp"), home: join(root, "home"), denyReadRoots: [],
    perCallMs: 10_000, parentEnv: { PATH: process.env.PATH }, agent: "author",
    ...(program ? { program } : {}),
    logLine: (line) => { lines.push(line); },
  });
  return tools;
};

const run = (name: string, args: Record<string, unknown>) =>
  tools!.execute({ id: "t", name, arguments: JSON.stringify(args) });

describe("the switch", () => {
  test("the tool is off unless the operator turns it on, and then the list is unchanged", () => {
    expect(programConfigFromEnv({})).toBeUndefined();
    expect(programConfigFromEnv({ ANIMA_WORK_PROGRAM: "0" })).toBeUndefined();
    expect(programConfigFromEnv({ ANIMA_WORK_PROGRAM: "1" })).toEqual({ enabled: true });
    expect(make(undefined).definitions.map((d) => d.name)).toEqual(["bash", "read", "write", "edit"]);
    expect(make({ enabled: false }).definitions.map((d) => d.name)).toEqual(["bash", "read", "write", "edit"]);
  });

  test("an old runtime makes the tool unavailable and says why in one line", () => {
    expect(atLeast("1.4.4")).toBe(true);
    expect(atLeast("1.10.0")).toBe(true);
    expect(atLeast("1.3.14")).toBe(false);
    expect(programRuntimeProblem("1.4.4")).toBe(
      havePsychoscript ? null : "the program tool needs the psychoscript package, which is not installed",
    );
    expect(programRuntimeProblem("1.3.14")).toContain("Bun 1.4");
  });

  test("the definition asks for one script and names the numeric sort and the regular-expression limit", () => {
    expect(PROGRAM_DEFINITION.name).toBe("program");
    expect((PROGRAM_DEFINITION.parameters as { required: string[] }).required).toEqual(["script"]);
    expect(PROGRAM_DEFINITION.description).toContain("sort() is numeric");
    expect(PROGRAM_DEFINITION.description).toMatch(/regular expressions may answer false/);
  });
});

// Runs without psychoscript or the sandbox: the signal an inner call runs under is plain host code.
describe("the inner-call signal", () => {
  test("a promise is never passed to AbortSignal.any, so building a signal cannot throw", () => {
    const program = new AbortController();
    let settle!: () => void;
    const exited = new Promise<void>((resolve) => { settle = resolve; });
    // Before the fix this line threw `TypeError: signals[1] is not of type AbortSignal`.
    const inner = innerCallSignal(program.signal, exited);
    expect(inner.signal).toBeInstanceOf(AbortSignal);
    expect(inner.signal.aborted).toBe(false);
    inner.release();
    settle();
  });

  test("it aborts with the program and stops listening once released", () => {
    const program = new AbortController();
    const inner = innerCallSignal(program.signal, new Promise<void>(() => {}));
    program.abort();
    expect(inner.signal.aborted).toBe(true);
    inner.release();
  });

  test("an already-aborted program makes the inner signal aborted at once", () => {
    const program = new AbortController();
    program.abort();
    const inner = innerCallSignal(program.signal, new Promise<void>(() => {}));
    expect(inner.signal.aborted).toBe(true);
    inner.release();
  });

  test("it aborts when the child exits, so a tool cannot keep writing after the program is reported stopped", async () => {
    const inner = innerCallSignal(new AbortController().signal, Promise.resolve(7));
    await Promise.resolve();
    await Promise.resolve();
    expect(inner.signal.aborted).toBe(true);
    inner.release();
  });
});

live("with the flag on", () => {
  test("a script calls each of the four functions and returns a value", async () => {
    make({ enabled: true });
    expect(tools!.definitions.map((d) => d.name)).toEqual(["bash", "read", "write", "edit", "program"]);
    const out = await run("program", {
      script: [
        "const w = await write({ path: 'a.txt', content: 'hello\\n' })",
        "const r = await read({ path: 'a.txt' })",
        "const e = await edit({ path: 'a.txt', old_string: 'hello', new_string: 'bye' })",
        "const b = await bash({ command: 'cat a.txt' })",
        "return { wrote: w.ok, first: r.text, edited: e.ok, seen: b.text }",
      ].join("\n"),
    });
    expect(out).toContain('"first":"hello\\n"');
    expect(out).toContain('"seen":"bye\\n"');
    expect(out).toMatch(/\[4 tool calls\]/);
  }, 30_000);

  test("a write outside the work root is refused exactly as a direct call is", async () => {
    make({ enabled: true });
    const direct = await run("write", { path: join(base, "outside.txt"), content: "x" });
    const viaProgram = await run("program", { script: "const r = await write({ path: '../outside.txt', content: 'x' })\nreturn r.text" });
    expect(direct).not.toContain("wrote 1 bytes");
    expect(viaProgram).not.toContain("wrote 1 bytes");
    expect(existsSync(join(base, "outside.txt"))).toBe(false);
  }, 30_000);

  test("a runaway program is stopped at its deadline and the host is unaffected", async () => {
    make({ enabled: true });
    const out = await run("program", { script: "let xs = []; for (;;) xs.push(new Array(100000).fill(1))" });
    expect(out).toMatch(/timed out|failed/);
    expect(await run("bash", { command: "echo still-here" })).toContain("still-here");
  }, 30_000);

  test("more inner calls than the limit stops the program", async () => {
    tools = createWorkTools({
      root, tree, tmp: join(root, "tmp"), home: join(root, "home"), denyReadRoots: [],
      perCallMs: 10_000, parentEnv: { PATH: process.env.PATH }, program: { enabled: true, maxInnerCalls: 2 },
    });
    const out = await run("program", {
      script: "for (let i = 0; i < 5; i += 1) await bash('true')\nreturn 'done'",
    });
    expect(out).toMatch(/more than 2 tool calls/);
    expect(out).not.toContain("done");
  }, 30_000);
});

describe("bounds", () => {
  test("a truncated output never exceeds its cap", () => {
    expect(bounded("x".repeat(100), 40).length).toBeLessThanOrEqual(40);
    expect(bounded("short", 40)).toBe("short");
  });

  test("a peer that never sends a newline cannot grow the buffer", async () => {
    const inbox = makeInbox();
    const chunk = new TextEncoder().encode("a".repeat(600_000));
    inbox.feed(chunk);
    inbox.feed(chunk);
    inbox.feed(new TextEncoder().encode("\n"));
    inbox.close();
    const first = await inbox.next();
    expect((first ?? "").length).toBeLessThan(1_000_000);
  });
});
