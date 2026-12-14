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
import { PROGRAM_DEFINITION, atLeast, programConfigFromEnv, programRuntimeProblem } from "../../src/codemode/program";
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
    expect(programRuntimeProblem("1.4.4")).toBeNull();
    expect(programRuntimeProblem("1.3.14")).toContain("Bun 1.4");
  });

  // Offering and running must answer the same question. A runtime that cannot host the tool used to keep `program`
  // out of the definition list while `execute` still ran a call, so a stale or forced call got a real answer.
  test("a runtime that cannot host the tool neither offers it nor runs a call", async () => {
    make({ enabled: true });
    const problem = programRuntimeProblem();
    if (problem === null) {
      // This runtime can host it; the consistency of the two answers is what the rest of the switch tests cover.
      expect(tools!.definitions.map((d) => d.name)).toContain("program");
      return;
    }
    expect(lines.some((line) => line.includes(problem))).toBe(true);
    expect(tools!.definitions.map((d) => d.name)).not.toContain("program");
    const out = await run("program", { script: "return 1" });
    expect(out).toBe("Error: unknown tool program");
  });

  test("the definition asks for one script and names the numeric sort and the regular-expression limit", () => {
    expect(PROGRAM_DEFINITION.name).toBe("program");
    expect((PROGRAM_DEFINITION.parameters as { required: string[] }).required).toEqual(["script"]);
    expect(PROGRAM_DEFINITION.description).toContain("sort() is numeric");
    expect(PROGRAM_DEFINITION.description).toMatch(/regular expressions may answer false/);
  });
});

live("with the flag on", () => {
  test("a script calls each of the four functions and returns a value", async () => {
    make({ enabled: true });
    expect(tools!.definitions.map((d) => d.name)).toEqual(["bash", "read", "write", "edit", "program"]);
    const out = await run("program", {
      script: [
        "const w = await write('a.txt', 'hello\\n')",
        "const r = await read('a.txt')",
        "const e = await edit('a.txt', 'hello', 'bye')",
        "const b = await bash('cat a.txt')",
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
    // The positional form must reach the direct tool (not arrive as `{}`), or this test would pass vacuously.
    const viaProgram = await run("program", { script: "const r = await write('../outside.txt', 'x')\nreturn r" });
    expect(direct).toMatch(/^Error:/);
    expect(viaProgram).toContain('"ok":false');
    expect(viaProgram).not.toContain("wrote 1 bytes");
    expect(existsSync(join(base, "outside.txt"))).toBe(false);
  }, 30_000);

  // A request line larger than the socket buffer is written in several pieces; without the drain handling it is
  // truncated on the wire and the program only ends at its deadline.
  test("a write of 1 MB, and of 1 MB of a multi-byte character, arrive whole", async () => {
    make({ enabled: true });
    const out = await run("program", {
      script: [
        "const a = await write('big.txt', 'x'.repeat(1000000))",
        "const b = await write('wide.txt', '\u00e9'.repeat(500000))",
        "return { a: a.ok, b: b.ok }",
      ].join("\n"),
    });
    expect(out).toContain('"a":true');
    expect(out).toContain('"b":true');
    expect(out).toMatch(/\[2 tool calls\]/);
    const sizes = await run("bash", { command: "wc -c < big.txt; wc -c < wide.txt" });
    expect(sizes).toContain("1000000");
    expect(sizes).toContain(String(Buffer.byteLength("\u00e9".repeat(500_000))));
  }, 60_000);

  test("a runaway program is stopped at its deadline and the host is unaffected", async () => {
    make({ enabled: true });
    const out = await run("program", { script: "let xs = []; for (;;) xs.push(new Array(100000).fill(1))" });
    expect(out).toMatch(/timed out|failed/);
    expect(await run("bash", { command: "echo still-here" })).toContain("still-here");
  }, 30_000);

  // The inner call runs under its own per-call limit, which is longer than the program's deadline. When the
  // deadline passes the in-flight call must be aborted (not merely abandoned), or its child outlives the program.
  test("an inner call still running at the deadline is aborted, not left to its per-call limit", async () => {
    tools = createWorkTools({
      root, tree, tmp: join(root, "tmp"), home: join(root, "home"), denyReadRoots: [],
      // The direct tool would allow this call for a minute; the program's own deadline is far shorter.
      perCallMs: 60_000, parentEnv: { PATH: process.env.PATH }, program: { enabled: true, timeoutMs: 1_500 },
    });
    const startedAt = Date.now();
    const out = await run("program", { script: "await bash('sleep 120')\nreturn 'done'" });
    const elapsed = Date.now() - startedAt;
    expect(out).toMatch(/timed out/);
    expect(out).not.toContain("done");
    // Abandoning the call instead of aborting it would return at the per-call limit, not at the program deadline.
    expect(elapsed).toBeLessThan(30_000);
    // The work root is swept when the program stops: nothing from that call is still running.
    // `sleep 12[0]` is a pattern for `sleep 120` that does not match this check's own command line.
    const strays = await run("bash", { command: "pgrep -f 'sleep 12[0]' || true" });
    expect(strays.trim()).toBe("");
  }, 90_000);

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
