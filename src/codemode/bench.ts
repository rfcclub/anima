/**
 * Offline measurement of the `exec` tool against direct tool calls (rfcclub/anima#273, success criterion 5).
 *
 * The question is cost, not capability: a fixed task set is run twice over the same fixture tree, once where the
 * planner spends one tool round per call and once where one round carries a script that makes several calls. Every
 * number comes from the run itself; a number the run cannot observe is reported as not measured, never estimated and
 * called measured.
 *
 * What is measured:
 * - **rounds**: model turns the planner needed, the unit the tool is meant to reduce.
 * - **context characters**: what the tool results added to the planner's context, which is what the provider bills as
 *   input on the following turn. Counted exactly; a token figure is derived only when a planner reports usage.
 * - **tokens**: only when the planner reports them (`usage`), summed per round. A scripted planner reports none.
 * - **pass rate**: a hidden behavioural check per task, so a cheaper arm that does not finish the task is visible.
 *
 * Both arms share the planner's decisions, the fixture, the tool implementations and the limits, so the only
 * difference between them is how the calls are carried. The `exec` arm needs psychoscript and its runtime; without
 * them it reports `skipped` with the reason instead of a number.
 */

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { runExec, type ExecToolGrant } from "./exec";

export type Arm = "direct-tools" | "exec";

export const ARMS: readonly Arm[] = ["direct-tools", "exec"];

/** The tool calls a task needs. Bash is not one of them: canned shell output would measure a shell, not the rounds. */
export interface BenchCall {
  name: "read" | "write" | "edit";
  args: Record<string, unknown>;
}

/** What one planner round decided. */
export interface PlannerRound {
  calls?: BenchCall[];
  /** One `exec` script for this round, for the `exec` arm. */
  script?: string;
  /** The planner is finished with the task. */
  done?: boolean;
  /** Provider-reported usage for this round, when there is a provider. Never estimated here. */
  usage?: { input: number; output: number };
}

export interface PlannerInput {
  task: BenchTask;
  round: number;
  /** What the tools returned so far, in order. */
  observations: readonly string[];
}

/** A planner is a model, or a scripted stand-in with the same interface. */
export interface Planner {
  readonly name: string;
  next(input: PlannerInput): Promise<PlannerRound>;
}

/** A task with a hidden behavioural check. The check text is never part of the prompt. */
export interface BenchTask {
  id: string;
  prompt: string;
  /** True when the finished tree does what the task asked, judged by behaviour rather than by matching text. */
  check(tree: string): boolean;
}

const read = (tree: string, path: string) => readFileSync(join(tree, path), "utf-8");

/** Runs a Bun program in the tree with a minimal environment and a wall limit, and reports whether it succeeded. */
function runs(tree: string, argv: string[], timeoutMs = 15_000): boolean {
  const proc = Bun.spawnSync([process.execPath, ...argv], {
    cwd: tree,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tree, TMPDIR: tree },
    timeout: timeoutMs,
    stdout: "pipe",
    stderr: "pipe",
  });
  return proc.exitCode === 0;
}

/** Runs a module expression in the tree and returns what it printed, or `undefined` when it could not run. */
function evaluate(tree: string, expression: string): string | undefined {
  const proc = Bun.spawnSync([process.execPath, "-e", `const out = await (async () => { ${expression} })(); console.log(JSON.stringify(out));`], {
    cwd: tree,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tree, TMPDIR: tree },
    timeout: 15_000,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) return undefined;
  return proc.stdout.toString().trim().split("\n").filter(Boolean).at(-1);
}

/** The fixture every run starts from: small, deterministic, no real path or secret. */
export const FIXTURE: Record<string, string> = {
  "util.ts": "export function oldName(value: number): number {\n  return value * 2;\n}\n",
  "sum.ts": "export function sum(values: number[]): number {\n  let total = 0;\n  for (let i = 0; i < values.length - 1; i += 1) total += values[i]!;\n  return total;\n}\n",
  "worker.ts": "export async function work(): Promise<void> {\n  await wait(250);\n  await wait(250);\n  await wait(250);\n}\n",
  "a.ts": "import { parseConfig } from './config';\nexport const a = parseConfig;\n",
  "b.ts": "import { parseConfig } from './config';\nexport const b = parseConfig;\n",
  "c.ts": "export const c = 3;\n",
  "config.ts": "export function parseConfig(): Record<string, string> {\n  return {};\n}\n",
  "calc.test.ts": "import { test, expect } from 'bun:test';\nimport { divide } from './calc';\n\ntest('divides', () => {\n  expect(divide(6, 2)).toBe(3);\n});\n",
  "calc.ts": "export function divide(a: number, b: number): number {\n  return a / b;\n}\n",
  "notes/one.md": "TODO one\nTODO two\n",
  "notes/two.md": "TODO three\n",
  // A small module set for the exploration task: each file is big enough that reading it into the context is a real
  // cost, which is the cost a script's derived answer avoids.
  ...Object.fromEntries(
    ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"].map((name, index) => [
      `modules/${name}.ts`,
      Array.from({ length: 40 }, (_, line) =>
        `export function ${name}Step${line}(input: number): number {\n  return input + ${line};\n}\n`,
      ).join("") + (index === 2 ? "export const MARKER = 'found-me';\n" : ""),
    ]),
  ),
};

/**
 * The fixed set. It is mixed on purpose: a rename, a bug fix, a substitution, a search that writes a list, a count,
 * and a behavioural test only the running code can settle. An arm cannot win by being good at one shape of task.
 *
 * Each check observes behaviour: the module is executed on sample input, or the task's own test file is run. None of
 * them searches for text an untouched fixture could also contain.
 */
export const BENCH_TASKS: readonly BenchTask[] = [
  {
    id: "rename-symbol",
    prompt: "In util.ts, rename the exported function oldName to newName and keep every caller working.",
    check: (tree) => {
      if (read(tree, "util.ts").includes("oldName")) return false;
      return evaluate(tree, `const m = await import("./util.ts"); return [typeof m.newName, m.newName?.(2), typeof m.oldName];`) === '["function",4,"undefined"]';
    },
  },
  {
    id: "fix-off-by-one",
    prompt: "sum.ts sums an array but skips the last element. Fix it.",
    check: (tree) => evaluate(tree, `const { sum } = await import("./sum.ts"); return [sum([1, 2, 3]), sum([]), sum([5])];`) === "[6,0,5]",
  },
  {
    id: "extract-constant",
    prompt: "Replace the repeated retry delay 250 in worker.ts with a single named constant.",
    check: (tree) => {
      const text = read(tree, "worker.ts");
      return /const\s+[A-Z][A-Z0-9_]*\s*=\s*250\b/.test(text) && (text.match(/\b250\b/g) ?? []).length <= 1;
    },
  },
  {
    id: "find-callers",
    prompt: "List every file that imports parseConfig, and write the list, one path per line, to callers.txt.",
    check: (tree) =>
      existsSync(join(tree, "callers.txt")) &&
      read(tree, "callers.txt").split("\n").map((line) => line.trim()).filter(Boolean).sort().join(",") === "a.ts,b.ts",
  },
  {
    id: "count-todos",
    prompt: "Count the TODO comments under notes/ and write just the number to todo-count.txt.",
    check: (tree) => existsSync(join(tree, "todo-count.txt")) && read(tree, "todo-count.txt").trim() === "3",
  },
  {
    id: "locate-marker",
    prompt: "Which file under modules/ declares MARKER, and what is its value? Write just `<file> <value>` to marker.txt.",
    // Behavioural: the answer must be the file that really declares it, and the value must be the one it declares.
    check: (tree) =>
      existsSync(join(tree, "marker.txt")) &&
      read(tree, "marker.txt").trim() === "modules/gamma.ts found-me",
  },
  {
    id: "add-test-case",
    prompt: "Add a test to calc.test.ts that covers dividing by zero: divide(1, 0) must keep returning Infinity, so the test fails if it returns anything else.",
    check: (tree) => {
      // Behavioural, not textual: swap `divide` for a wrong variant and for the fixture's own variant, and require the
      // suite to fail on the wrong one and pass on the right one. An untouched calc.test.ts passes both, so it cannot
      // pass this check by standing still.
      const original = read(tree, "calc.ts");
      const withDivide = (body: string) => writeFileSync(join(tree, "calc.ts"), `export function divide(a: number, b: number): number {\n  ${body}\n}\n`);
      try {
        withDivide("return b === 0 ? 0 : a / b;");
        const catchesWrong = !runs(tree, ["test", "calc.test.ts"]);
        withDivide("return a / b;");
        const passesCorrect = runs(tree, ["test", "calc.test.ts"]);
        return catchesWrong && passesCorrect;
      } finally {
        writeFileSync(join(tree, "calc.ts"), original);
      }
    },
  },
];

export interface ToolOutcome {
  ok: boolean;
  text: string;
}

/**
 * The tools both arms call, confined to one scratch tree. It is a fixture boundary, not a security boundary: the
 * guest's confinement is qualified separately (`qualification.ts`), and the real tool grants its own policy.
 */
export function treeTools(tree: string): (call: BenchCall) => ToolOutcome {
  const inside = (path: string): string => {
    const full = resolve(tree, path);
    const rel = relative(tree, full);
    if (rel.startsWith("..") || isAbsolute(rel)) throw new RangeError(`path escapes the scratch tree: ${path}`);
    return full;
  };
  return (call) => {
    try {
      switch (call.name) {
        case "read":
          return { ok: true, text: readFileSync(inside(String(call.args.path ?? "")), "utf-8").slice(0, 20_000) };
        case "write": {
          const full = inside(String(call.args.path ?? ""));
          mkdirSync(dirname(full), { recursive: true });
          writeFileSync(full, String(call.args.content ?? ""));
          return { ok: true, text: `wrote ${relative(tree, full).split(sep).join("/")}` };
        }
        case "edit": {
          const full = inside(String(call.args.path ?? ""));
          const before = readFileSync(full, "utf-8");
          const old = String(call.args.old_string ?? "");
          if (!before.includes(old)) return { ok: false, text: `Error: old_string not found in ${String(call.args.path ?? "")}` };
          writeFileSync(full, before.replace(old, String(call.args.new_string ?? "")));
          return { ok: true, text: "edited" };
        }
        default:
          return { ok: false, text: `Error: unknown tool ${String((call as { name: unknown }).name)}` };
      }
    } catch (error) {
      return { ok: false, text: `Error: ${error instanceof Error ? error.message : String(error)}` };
    }
  };
}

/** The grants the `exec` arm is given: the same three tools, each answering as the direct call would. */
export function treeGrants(tree: string): ExecToolGrant[] {
  const run = treeTools(tree);
  const grant = (name: BenchCall["name"], parameters: string, description: string): ExecToolGrant => ({
    signature: { name, description, parameters },
    call: async (args) => run({ name, args }),
  });
  return [
    grant("read", "{ path: string }", "Read a file in the task tree."),
    grant("write", "{ path: string; content: string }", "Write content to a file in the task tree."),
    grant("edit", "{ path: string; old_string: string; new_string: string }", "Replace the first occurrence of old_string."),
  ];
}

export interface TaskRun {
  task: string;
  passed: boolean;
  /** Model rounds spent on this task. */
  rounds: number;
  /** Tool results' characters that entered the planner's context. */
  contextChars: number;
  wallMs: number;
  /** Only when the planner reported usage on every round. */
  tokens?: { input: number; output: number };
}

export interface ArmReport {
  arm: Arm;
  runs: { run: number; tasks: TaskRun[]; rounds: number; contextChars: number; wallMs: number; tokens?: { input: number; output: number } }[];
  rounds: number;
  contextChars: number;
  wallMs: number;
  tokens?: { input: number; output: number };
  passRate: number;
  /** Set when the arm could not be run honestly. Never a stand-in number. */
  skipped?: string;
}

export interface BenchReport {
  /** The planner (model) recorded with every number, so a later run can be compared to this one. */
  planner: string;
  runs: number;
  arms: ArmReport[];
  at: string;
}

export interface BenchOptions {
  /**
   * What decides each round. The two arms receive the same planner by default, which is only fair when the planner
   * can answer for both; a factory gives each arm its own (`arm) => scriptedPlanner(arm)`), so one run compares the
   * two shapes of the same fixed decisions.
   */
  planner: Planner | ((arm: Arm) => Planner);
  runs?: number;
  /** Rounds after which a task counts as unfinished. */
  maxRounds?: number;
  tasks?: readonly BenchTask[];
  /** Injected clock, so a test can measure without waiting. */
  now?: () => number;
  /** Runs only some arms; the `exec` arm is skipped with a reason when psychoscript cannot run here. */
  arms?: readonly Arm[];
}

const ROUND_CAP = 20;

/**
 * The reason this host cannot run the `exec` arm, or null when it can.
 *
 * This is a capability probe, not a version sniff: the harness measures the interpreter where it actually runs, so the
 * report can name a runtime the tool itself is still withheld from. The tool's own availability stays version-gated
 * (see `execRuntimeProblem`), which is the conservative answer for a model's live surface; the measurement only needs
 * to know whether a number is real.
 */
export async function execBenchProblem(): Promise<string | null> {
  const entry = new URL("../../node_modules/psychoscript/package.json", import.meta.url);
  if (!existsSync(entry)) return "psychoscript is not installed";
  try {
    const { Host, Runtime } = await import("psychoscript");
    const runtime = Runtime.make({ globals: () => ({ probe: Host.fn(() => "ok") }) });
    const run = await runtime.execute("return probe()");
    if (!run.ok) return `psychoscript cannot run a program here (${run.error.message.split("\n")[0]})`;
  } catch (error) {
    return `psychoscript cannot load here (${error instanceof Error ? error.message.split("\n")[0] : String(error)})`;
  }
  return null;
}

function writeFixture(tree: string): void {
  for (const [path, text] of Object.entries(FIXTURE)) {
    const full = join(tree, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
}

/** One task in one run, against a fresh copy of the fixture, judged by the task's own check. */
async function runTask(
  planner: Planner,
  task: BenchTask,
  arm: Arm,
  options: { maxRounds: number; now: () => number },
): Promise<TaskRun> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), `exec-bench-${arm}-`)));
  const tree = join(base, "tree");
  mkdirSync(join(tree, "node_modules"), { recursive: true });
  for (const dir of ["tmp", "home"]) mkdirSync(join(base, dir), { recursive: true });
  writeFixture(tree);
  const direct = treeTools(tree);
  const grants = treeGrants(tree);
  const observations: string[] = [];
  const started = options.now();
  let rounds = 0;
  let contextChars = 0;
  let tokens: { input: number; output: number } | undefined;
  let tokensComplete = true;
  try {
    while (rounds < options.maxRounds && options.now() - started < 120_000) {
      rounds += 1;
      const round = await planner.next({ task, round: rounds, observations: [...observations] });
      if (round.usage) {
        tokens = { input: (tokens?.input ?? 0) + round.usage.input, output: (tokens?.output ?? 0) + round.usage.output };
      } else tokensComplete = false;
      if (arm === "direct-tools") {
        for (const call of round.calls ?? []) {
          // One direct tool result per call, each of which the model reads back on the next round.
          const outcome = direct(call);
          observations.push(`${call.name} ${outcome.ok ? "ok" : "error"}: ${outcome.text}`);
          contextChars += outcome.text.length;
        }
      } else if (typeof round.script === "string") {
        // One program tool result for the whole round: the script's structured result, not each call's text.
        const result = await runExec({
          script: round.script,
          grants,
          config: { enabled: true, timeoutMs: 20_000 },
          root: base,
          tree,
          tmp: join(base, "tmp"),
          home: join(base, "home"),
          parentEnv: { PATH: process.env.PATH },
          spawnArgv: (argv) => argv,
        });
        const text = JSON.stringify(result);
        observations.push(`exec ${result.ok ? "ok" : "error"}: ${text}`);
        contextChars += text.length;
      }
      if (round.done) break;
    }
    let passed = false;
    try {
      passed = task.check(tree);
    } catch {
      passed = false; // a check that cannot run is a failure, never a pass
    }
    return {
      task: task.id,
      passed,
      rounds,
      contextChars,
      wallMs: options.now() - started,
      ...(tokens && tokensComplete ? { tokens } : {}),
    };
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

function sumTokens(tasks: TaskRun[]): { input: number; output: number } | undefined {
  if (tasks.length === 0 || tasks.some((task) => task.tokens === undefined)) return undefined;
  return tasks.reduce((acc, task) => ({ input: acc.input + task.tokens!.input, output: acc.output + task.tokens!.output }), { input: 0, output: 0 });
}

/**
 * The options one arm needs: everything about a run except which arms and which planner, because the caller supplies
 * those. `runBench` passes its whole option object here, so both entry points take the same settings.
 */
export type ArmOptions = Omit<BenchOptions, "planner" | "arms">;

/** Runs the fixed set against one arm, `runs` times. */
export async function runArm(arm: Arm, planner: Planner, options: ArmOptions = {}): Promise<ArmReport> {
  if (arm === "exec") {
    const problem = await execBenchProblem();
    if (problem !== null) {
      return { arm, runs: [], rounds: 0, contextChars: 0, wallMs: 0, passRate: 0, skipped: problem };
    }
  }
  const now = options.now ?? (() => Date.now());
  const runs = options.runs ?? 1;
  const tasks = options.tasks ?? BENCH_TASKS;
  const maxRounds = options.maxRounds ?? ROUND_CAP;
  const results: ArmReport["runs"] = [];
  for (let run = 1; run <= runs; run += 1) {
    const taskRuns: TaskRun[] = [];
    for (const task of tasks) taskRuns.push(await runTask(planner, task, arm, { maxRounds, now }));
    const tokens = sumTokens(taskRuns);
    results.push({
      run,
      tasks: taskRuns,
      rounds: taskRuns.reduce((sum, task) => sum + task.rounds, 0),
      contextChars: taskRuns.reduce((sum, task) => sum + task.contextChars, 0),
      wallMs: taskRuns.reduce((sum, task) => sum + task.wallMs, 0),
      ...(tokens ? { tokens } : {}),
    });
  }
  const allTasks = results.flatMap((run) => run.tasks);
  const tokens = sumTokens(allTasks);
  return {
    arm,
    runs: results,
    rounds: results.reduce((sum, run) => sum + run.rounds, 0),
    contextChars: results.reduce((sum, run) => sum + run.contextChars, 0),
    wallMs: results.reduce((sum, run) => sum + run.wallMs, 0),
    ...(tokens ? { tokens } : {}),
    passRate: allTasks.length === 0 ? 0 : allTasks.filter((task) => task.passed).length / allTasks.length,
  };
}

/** Runs every arm against the same planner and returns one report. */
export async function runBench(options: BenchOptions): Promise<BenchReport> {
  const arms = options.arms ?? ARMS;
  const forArm = typeof options.planner === "function" ? options.planner : () => options.planner as Planner;
  const reports: ArmReport[] = [];
  for (const arm of arms) reports.push(await runArm(arm, forArm(arm), options));
  const first = forArm(arms[0] ?? "direct-tools");
  return {
    // One name for the planner, so a report can be compared to another: a factory that mixes planners names them both.
    planner: arms.every((arm) => forArm(arm).name === first.name) ? first.name : arms.map((arm) => `${arm}:${forArm(arm).name}`).join(","),
    runs: options.runs ?? 1,
    arms: reports,
    at: new Date(options.now ? options.now() : Date.now()).toISOString(),
  };
}

/** The paired difference of the two arms over one task, when both measured it. */
export interface PairDelta {
  task: string;
  roundDelta: number;
  contextCharDelta: number;
  tokenDelta?: number;
  directPassed: boolean;
  execPassed: boolean;
}

/** Task-by-task differences: `exec` minus `direct`, so a negative number is the saving. */
export function pairDeltas(report: BenchReport): PairDelta[] {
  const direct = report.arms.find((arm) => arm.arm === "direct-tools");
  const exec = report.arms.find((arm) => arm.arm === "exec");
  if (!direct || !exec || exec.skipped) return [];
  const byTask = (arm: ArmReport) => {
    const out = new Map<string, TaskRun>();
    for (const run of arm.runs) for (const task of run.tasks) out.set(task.task, task);
    return out;
  };
  const left = byTask(direct);
  const right = byTask(exec);
  const deltas: PairDelta[] = [];
  for (const [task, a] of left) {
    const b = right.get(task);
    if (!b) continue;
    deltas.push({
      task,
      roundDelta: b.rounds - a.rounds,
      contextCharDelta: b.contextChars - a.contextChars,
      ...(a.tokens && b.tokens ? { tokenDelta: b.tokens.input + b.tokens.output - a.tokens.input - a.tokens.output } : {}),
      directPassed: a.passed,
      execPassed: b.passed,
    });
  }
  return deltas;
}

const tokensText = (tokens: { input: number; output: number } | undefined) =>
  tokens ? `${tokens.input} in / ${tokens.output} out` : "not reported";

/** The report as text: one block per arm, then the paired differences. */
export function formatReport(report: BenchReport): string {
  const lines = [`exec benchmark: planner ${report.planner}, ${report.runs} run(s), at ${report.at}`];
  for (const arm of report.arms) {
    if (arm.skipped) {
      lines.push(`arm ${arm.arm}: skipped (${arm.skipped})`);
      continue;
    }
    lines.push(`arm ${arm.arm}: rounds ${arm.rounds}, context ${arm.contextChars} chars, wall ${arm.wallMs} ms, tokens ${tokensText(arm.tokens)}, pass rate ${(arm.passRate * 100).toFixed(0)}%`);
    for (const run of arm.runs) {
      lines.push(`  run ${run.run}: rounds ${run.rounds}, context ${run.contextChars} chars, wall ${run.wallMs} ms, tokens ${tokensText(run.tokens)}, pass rate ${((run.tasks.filter((t) => t.passed).length / Math.max(1, run.tasks.length)) * 100).toFixed(0)}%`);
    }
  }
  const deltas = pairDeltas(report);
  if (deltas.length > 0) {
    lines.push("paired differences (exec - direct; negative is a saving):");
    for (const delta of deltas) {
      lines.push(
        `  ${delta.task}: rounds ${delta.roundDelta >= 0 ? "+" : ""}${delta.roundDelta}, context ${delta.contextCharDelta >= 0 ? "+" : ""}${delta.contextCharDelta} chars, tokens ${delta.tokenDelta === undefined ? "not reported" : `${delta.tokenDelta >= 0 ? "+" : ""}${delta.tokenDelta}`}, passed direct ${delta.directPassed} / exec ${delta.execPassed}`,
      );
    }
  }
  return lines.join("\n");
}

/**
 * A planner that replays a fixed decision sequence per task and reports no usage, so the harness can be exercised with
 * no model and no network. `scripted` is recorded as the planner name, so its numbers can never be mistaken for a
 * model's.
 */
const SCRIPTED_DIRECT: Record<string, BenchCall[][]> = {
  "rename-symbol": [
    [{ name: "read", args: { path: "util.ts" } }],
    [{ name: "edit", args: { path: "util.ts", old_string: "oldName", new_string: "newName" } }],
  ],
  "fix-off-by-one": [
    [{ name: "read", args: { path: "sum.ts" } }],
    [{ name: "edit", args: { path: "sum.ts", old_string: "i < values.length - 1", new_string: "i < values.length" } }],
  ],
  "extract-constant": [
    [{ name: "read", args: { path: "worker.ts" } }],
    [{ name: "write", args: { path: "worker.ts", content: "const RETRY_DELAY = 250;\n\nexport async function work(): Promise<void> {\n  await wait(RETRY_DELAY);\n  await wait(RETRY_DELAY);\n  await wait(RETRY_DELAY);\n}\n" } }],
  ],
  "find-callers": [
    [{ name: "read", args: { path: "a.ts" } }, { name: "read", args: { path: "b.ts" } }, { name: "read", args: { path: "c.ts" } }],
    [{ name: "write", args: { path: "callers.txt", content: "a.ts\nb.ts\n" } }],
  ],
  "count-todos": [
    [{ name: "read", args: { path: "notes/one.md" } }, { name: "read", args: { path: "notes/two.md" } }],
    [{ name: "write", args: { path: "todo-count.txt", content: "3\n" } }],
  ],
  "add-test-case": [
    [{ name: "read", args: { path: "calc.test.ts" } }],
    [{ name: "write", args: { path: "calc.test.ts", content: "import { test, expect } from 'bun:test';\nimport { divide } from './calc';\n\ntest('divides', () => {\n  expect(divide(6, 2)).toBe(3);\n});\n\ntest('dividing by zero returns Infinity', () => {\n  expect(divide(1, 0)).toBe(Infinity);\n});\n" } }],
  ],
  // Exploration: one file per round, each read into the context whole, until the marker is found.
  "locate-marker": [
    [{ name: "read", args: { path: "modules/alpha.ts" } }],
    [{ name: "read", args: { path: "modules/beta.ts" } }],
    [{ name: "read", args: { path: "modules/gamma.ts" } }],
    [{ name: "write", args: { path: "marker.txt", content: "modules/gamma.ts found-me\n" } }],
  ],
};

const SCRIPTED_EXEC: Record<string, string[]> = {
  "rename-symbol": [
    [
      "const { text } = await tools.read({ path: 'util.ts' })",
      "const updated = text.replace('oldName', 'newName')",
      "const written = await tools.write({ path: 'util.ts', content: updated })",
      "return { read: text.length, written: written.ok }",
    ].join("\n"),
  ],
  "fix-off-by-one": [
    [
      "const { text } = await tools.read({ path: 'sum.ts' })",
      "const fixed = text.replace('i < values.length - 1', 'i < values.length')",
      "const written = await tools.write({ path: 'sum.ts', content: fixed })",
      "return written.ok",
    ].join("\n"),
  ],
  "extract-constant": [
    [
      "const { text } = await tools.read({ path: 'worker.ts' })",
      "const body = 'const RETRY_DELAY = 250;\\n\\n' + text.split('\\n').slice(2).join('\\n').replaceAll('250', 'RETRY_DELAY')",
      "const written = await tools.write({ path: 'worker.ts', content: body })",
      "return written.ok",
    ].join("\n"),
  ],
  "find-callers": [
    [
      "const files = ['a.ts', 'b.ts', 'c.ts']",
      "const hits = []",
      "for (const path of files) {",
      "  const { text } = await tools.read({ path })",
      "  if (text.includes('parseConfig')) hits.push(path)",
      "}",
      "const written = await tools.write({ path: 'callers.txt', content: hits.join('\\n') + '\\n' })",
      "return { callers: hits, written: written.ok }",
    ].join("\n"),
  ],
  "count-todos": [
    [
      "const files = ['notes/one.md', 'notes/two.md']",
      "let count = 0",
      "for (const path of files) {",
      "  const { text } = await tools.read({ path })",
      "  count += text.split('\\n').filter((line) => line.includes('TODO')).length",
      "}",
      "const written = await tools.write({ path: 'todo-count.txt', content: String(count) + '\\n' })",
      "return { count, written: written.ok }",
    ].join("\n"),
  ],
  "add-test-case": [
    [
      "const { text } = await tools.read({ path: 'calc.test.ts' })",
      "const added = text + \"\\ntest('dividing by zero returns Infinity', () => {\\n  expect(divide(1, 0)).toBe(Infinity);\\n});\\n\"",
      "const written = await tools.write({ path: 'calc.test.ts', content: added })",
      "return written.ok",
    ].join("\n"),
  ],
  // Exploration as one round: the script reads every file and returns only the line that matters.
  "locate-marker": [
    [
      "const names = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta']",
      "let where = ''",
      "let value = ''",
      "for (const name of names) {",
      "  const path = `modules/${name}.ts`",
      "  const { text } = await tools.read({ path })",
      "  const line = text.split('\\n').find((candidate) => candidate.includes('MARKER'))",
      "  if (line) { where = path; value = line.split('=')[1]?.trim().replaceAll(\"'\", '').replace(';', '') ?? ''; break }",
      "}",
      "const written = await tools.write({ path: 'marker.txt', content: `${where} ${value}\\n` })",
      "return { where, value, written: written.ok }",
    ].join("\n"),
  ],
};

/** A planner that replays the fixed decision for each arm, then says it is done. It reports no usage on purpose. */
export function scriptedPlanner(arm: Arm): Planner {
  return {
    name: "scripted",
    async next({ task, round }) {
      if (arm === "direct-tools") {
        const script = SCRIPTED_DIRECT[task.id] ?? [];
        const calls = script[round - 1];
        if (!calls) return { calls: [], done: true };
        return { calls, done: round >= script.length };
      }
      const script = SCRIPTED_EXEC[task.id] ?? [];
      const round1 = script[round - 1];
      if (round1 === undefined) return { done: true };
      return { script: round1, done: round >= script.length };
    },
  };
}

if (import.meta.main) {
  const arg = (name: string, fallback: number): number => {
    const at = process.argv.indexOf(`--${name}`);
    const raw = at === -1 ? undefined : process.argv[at + 1];
    const value = raw === undefined ? fallback : Number(raw);
    if (!Number.isInteger(value) || value < 1) throw new RangeError(`--${name} must be a positive integer`);
    return value;
  };
  const runs = arg("runs", 1);
  // Each arm is measured with the planner written for it: the same tasks and tools, different carriers.
  const arms: ArmReport[] = [];
  for (const arm of ARMS) arms.push(await runArm(arm, scriptedPlanner(arm), { runs }));
  console.log(formatReport({ planner: "scripted", runs, arms, at: new Date().toISOString() }));
}
