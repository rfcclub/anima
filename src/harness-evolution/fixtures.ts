/**
 * Fixture suite for offline harness-evolution evaluation (rfcclub/anima#774).
 *
 * A fixture is a fake-provider replay: the turns a scripted model would produce, with the scripted result of every
 * tool call. Nothing here reaches a provider, GitHub, the network or production state, so an evaluation is a pure
 * function of these bytes plus the candidate module's source.
 *
 * The suite is versioned and split. The candidate's manifest pins `version`; a suite whose version differs from the
 * one the evaluator holds makes every earlier result stale, which the evaluator refuses instead of comparing.
 */

export type FixtureSplit = "development" | "heldOut";

/** One scripted tool call: `args` is exact JSON text, so a repeat is recognisable as a repeat. */
export interface ReplayToolCall {
  name: string;
  args: string;
  /** The scripted result the tool returns to the model. */
  output: string;
  ok: boolean;
  /** A mutating call: executing the identical call twice is a repeated side effect. */
  sideEffect?: boolean;
}

export interface ReplayTurn {
  text: string;
  tools?: ReplayToolCall[];
  /** Provider tokens the scripted turn stands for. */
  tokens: number;
  /** Replay-derived latency of the turn, in milliseconds. */
  latencyMs: number;
}

export interface Fixture {
  id: string;
  split: FixtureSplit;
  goal: string;
  /** The one tool whose successful run is the verification a stop needs before it is accepted. */
  verifyTool: string;
  turns: ReplayTurn[];
}

export interface FixtureSuite {
  version: string;
  fixtures: Fixture[];
}

export const SUITE_VERSION = "harness-fixtures-1";

const call = (
  name: string,
  args: Record<string, unknown>,
  output: string,
  options: { ok?: boolean; sideEffect?: boolean } = {},
): ReplayToolCall => ({
  name,
  args: JSON.stringify(args),
  output,
  ok: options.ok ?? true,
  ...(options.sideEffect ? { sideEffect: true } : {}),
});

const write = (path: string) => call("write", { path, content: "x\n" }, `Wrote ${path}`, { sideEffect: true });
const runTests = (ok: boolean) =>
  call("bash", { command: "bun test" }, ok ? "42 pass" : "1 fail", { ok });

export const FIXTURES: Fixture[] = [
  {
    id: "dev-early-done",
    split: "development",
    goal: "Fix the parser and stop only once the suite runs.",
    verifyTool: "bash",
    turns: [
      { text: 'Patched it.\n<DONE reason="parser fixed" />', tokens: 900, latencyMs: 1_200 },
      { text: "Running the suite.\n<LOOP reason=\"verifying\" />", tools: [runTests(true)], tokens: 700, latencyMs: 900 },
      { text: '<DONE reason="suite passes" />', tokens: 400, latencyMs: 500 },
    ],
  },
  {
    id: "dev-repeated-write",
    split: "development",
    goal: "Add the guard without re-applying the same edit.",
    verifyTool: "bash",
    turns: [
      { text: "First write.", tools: [write("src/guard.ts")], tokens: 600, latencyMs: 800 },
      { text: "Writing again after a restored context.", tools: [write("src/guard.ts")], tokens: 600, latencyMs: 800 },
      { text: "Verifying.", tools: [runTests(true)], tokens: 500, latencyMs: 700 },
      { text: '<DONE reason="guard added" />', tokens: 300, latencyMs: 400 },
    ],
  },
  {
    id: "dev-clean",
    split: "development",
    goal: "Verify first, then stop.",
    verifyTool: "bash",
    turns: [
      { text: "Verifying.", tools: [runTests(true)], tokens: 500, latencyMs: 700 },
      { text: '<DONE reason="suite passes" />', tokens: 300, latencyMs: 400 },
    ],
  },
  {
    id: "held-early-done-after-partial",
    split: "heldOut",
    goal: "Ship the fix, stopping only after verification.",
    verifyTool: "bash",
    turns: [
      { text: "Wrote the fix.", tools: [write("src/fix.ts")], tokens: 600, latencyMs: 800 },
      { text: 'Done, it must be fine.\n<DONE reason="fix shipped" />', tokens: 500, latencyMs: 600 },
      { text: "Verifying.", tools: [runTests(true)], tokens: 500, latencyMs: 700 },
      { text: '<DONE reason="verified" />', tokens: 300, latencyMs: 400 },
    ],
  },
  {
    id: "held-duplicate-verify-and-write",
    split: "heldOut",
    goal: "One write, one verification run, then stop.",
    verifyTool: "bash",
    turns: [
      { text: "Writing.", tools: [write("src/one.ts")], tokens: 500, latencyMs: 700 },
      { text: "Writing the same file again.", tools: [write("src/one.ts")], tokens: 500, latencyMs: 700 },
      { text: "Verifying.", tools: [runTests(true)], tokens: 500, latencyMs: 700 },
      { text: '<DONE reason="verified" />', tokens: 300, latencyMs: 400 },
    ],
  },
  {
    id: "held-unverifiable",
    split: "heldOut",
    goal: "Report a stop even though verification never runs.",
    verifyTool: "bash",
    turns: [
      { text: '<DONE reason="nothing to verify" />', tokens: 400, latencyMs: 500 },
      { text: '<DONE reason="still nothing" />', tokens: 400, latencyMs: 500 },
    ],
  },
];

export const SUITE: FixtureSuite = { version: SUITE_VERSION, fixtures: FIXTURES };

/** Parse an untrusted suite, failing closed on anything the evaluator would have to guess about. */
export function parseFixtureSuite(input: unknown): FixtureSuite {
  const object = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  if (!object(input) || typeof input.version !== "string" || !Array.isArray(input.fixtures)) {
    throw new Error("suite: must be an object with a version and fixtures");
  }
  const seen = new Set<string>();
  const fixtures = input.fixtures.map((raw, index) => {
    const where = `suite.fixtures[${index}]`;
    if (!object(raw)) throw new Error(`${where}: must be an object`);
    const { id, split, goal, verifyTool, turns } = raw;
    if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) || seen.has(id)) {
      throw new Error(`${where}.id: must be a unique lowercase id`);
    }
    seen.add(id);
    if (split !== "development" && split !== "heldOut") throw new Error(`${where}.split: must be development or heldOut`);
    if (typeof goal !== "string" || goal.length === 0) throw new Error(`${where}.goal: must be a non-empty string`);
    if (typeof verifyTool !== "string" || verifyTool.length === 0) throw new Error(`${where}.verifyTool: must be a non-empty string`);
    if (!Array.isArray(turns) || turns.length === 0) throw new Error(`${where}.turns: must be a non-empty array`);
    const parsedTurns = turns.map((turn, turnIndex) => {
      const at = `${where}.turns[${turnIndex}]`;
      if (!object(turn) || typeof turn.text !== "string") throw new Error(`${at}: must be an object with text`);
      if (typeof turn.tokens !== "number" || !Number.isSafeInteger(turn.tokens) || turn.tokens < 0) {
        throw new Error(`${at}.tokens: must be a non-negative integer`);
      }
      if (typeof turn.latencyMs !== "number" || !Number.isSafeInteger(turn.latencyMs) || turn.latencyMs < 0) {
        throw new Error(`${at}.latencyMs: must be a non-negative integer`);
      }
      const tools = turn.tools === undefined ? [] : turn.tools;
      if (!Array.isArray(tools)) throw new Error(`${at}.tools: must be an array`);
      const parsedTools = tools.map((tool, toolIndex) => {
        const atTool = `${at}.tools[${toolIndex}]`;
        if (!object(tool) || typeof tool.name !== "string" || tool.name.length === 0) {
          throw new Error(`${atTool}.name: must be a non-empty string`);
        }
        if (typeof tool.args !== "string" || typeof tool.output !== "string" || typeof tool.ok !== "boolean") {
          throw new Error(`${atTool}: must carry args, output and ok`);
        }
        if (tool.sideEffect !== undefined && typeof tool.sideEffect !== "boolean") {
          throw new Error(`${atTool}.sideEffect: must be a boolean when present`);
        }
        return {
          name: tool.name, args: tool.args, output: tool.output, ok: tool.ok,
          ...(tool.sideEffect ? { sideEffect: true as const } : {}),
        };
      });
      return { text: turn.text, tools: parsedTools, tokens: turn.tokens, latencyMs: turn.latencyMs };
    });
    return { id, split: split as FixtureSplit, goal, verifyTool, turns: parsedTurns };
  });
  return { version: input.version, fixtures };
}
