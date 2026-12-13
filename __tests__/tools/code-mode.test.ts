import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildToolDefinitions } from "../../src/tools/definitions";
import { executeTool } from "../../src/tools/executor";
import { TurnRunner, type TurnContext, type TurnEvent } from "../../src/agents/turn-runner";
import type { ToolPolicy } from "../../src/config/types";
import type { ProviderRequest, ProviderResponse } from "../../src/providers/interface";
import { MAX_PROGRAM_CHARS, MAX_RESULT_CHARS, MAX_SAVED_CHARS, runCodeMode } from "../../src/tools/code-mode";

const call = (name: string, args: Record<string, unknown>) => ({ id: "t1", name, arguments: JSON.stringify(args) });

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "anima-code-mode-")));
  const allowed = join(root, "allowed");
  const outside = join(root, "outside");
  mkdirSync(allowed);
  mkdirSync(outside);
  writeFileSync(join(allowed, "a.ts"), "export const alpha = 1;\nconst hidden = 2;\n");
  writeFileSync(join(allowed, "b.ts"), "export const beta = 3;\n");
  writeFileSync(join(allowed, "big.txt"), "export const big = 1;\n".repeat(400));
  writeFileSync(join(allowed, "c.ts"), "call (alpha) now\n");
  // A line that would make a backtracking regex engine take minutes; the literal matcher scans it linearly.
  // Kept under the saved-value cap, so the pick sees the whole line instead of a truncated one.
  writeFileSync(join(allowed, "redos.txt"), `${"a".repeat(7_000)}!\n`);
  writeFileSync(join(outside, "secret.ts"), "export const secret = 4;\n");
  return { root, allowed, outside, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const policyWith = (enforce: ToolPolicy["enforce"], allowedRoots: string[]): ToolPolicy =>
  ({ allowedRoots, readOnlyRoots: [], allowedTools: ["read", "grep", "glob", "anima_exec"], enforce });

describe("anima_exec code mode", () => {
  test("[AC-1] a multi-step program runs in one tool round instead of one round per call", async () => {
    const fx = fixture();
    try {
      const program = {
        result: "kept",
        steps: [
          { tool: "read", args: { path: "a.ts" }, save: "a" },
          { tool: "read", args: { path: "b.ts" }, save: "b" },
          { pick: ["a", "b"], where: "^export", save: "kept" },
        ],
      };
      const requests: ProviderRequest[] = [];
      const scripted: ProviderResponse[] = [
        { message: { role: "assistant", content: "" }, tool_calls: [{ id: "c1", name: "anima_exec", arguments: JSON.stringify(program) }] },
        { message: { role: "assistant", content: "done" } },
      ];
      const ctx: TurnContext = {
        provider: {
          name: "fixture",
          query: async (req) => {
            requests.push({ ...req, messages: structuredClone(req.messages) });
            return scripted[requests.length - 1]!;
          },
        },
        messages: [{ role: "user", content: "summarise the exports" }],
        tools: buildToolDefinitions(["read", "grep", "glob", "anima_exec"]),
        policy: policyWith("block", [fx.allowed]),
        agentName: "fixture", cwd: fx.allowed, mode: "edit",
        limits: { maxIterations: 8 },
      };
      const events: TurnEvent[] = [];
      for await (const event of new TurnRunner().run(ctx)) events.push(event);

      // Two provider queries: the tool round and the final answer. Direct calls would need four.
      expect(requests).toHaveLength(2);
      const result = events.find((e) => e.type === "tool-result");
      expect(result).toBeDefined();
      if (result?.type !== "tool-result") throw new Error("expected a tool result");
      expect(result.blocked).toBe(false);
      const parsed = JSON.parse(result.result) as { result: string; trace: Array<Record<string, unknown>> };
      expect(parsed.result).toBe("export const alpha = 1;\nexport const beta = 3;");
      expect(parsed.trace.map((entry) => entry.tool ?? entry.op)).toEqual(["read", "read", "pick"]);
    } finally {
      fx.cleanup();
    }
  });

  test("[AC-2] the tool surface and every bound fail closed", async () => {
    const fx = fixture();
    try {
      const opts = { cwd: fx.allowed, agentName: "fixture", policy: policyWith("block", [fx.allowed]) };
      const cases: Array<Record<string, unknown>> = [
        { steps: [{ tool: "write", args: { path: "x.ts", content: "no" } }] },
        { steps: [{ tool: "bash", args: { command: "true" } }] },
        { steps: [{ tool: "read", args: { path: "a.ts" }, save: "a" }, { pick: ["a"], where: "x".repeat(300) }] },
        { steps: Array.from({ length: 33 }, () => ({ tool: "read", args: { path: "a.ts" } })) },
        { steps: [] },
        { notAStepsList: true },
      ];
      for (const program of cases) {
        const out = await executeTool(call("anima_exec", program), opts);
        expect(out.startsWith("Error:")).toBe(true);
      }
      // A surface tool the agent also lists runs inside the program.
      const listed = await executeTool(call("anima_exec", { steps: [{ tool: "read", args: { path: "a.ts" } }] }), {
        cwd: fx.allowed, agentName: "fixture",
        policy: { allowedRoots: [fx.allowed], allowedTools: ["read", "anima_exec"], enforce: "warn" },
      });
      const listedValue = JSON.parse(listed) as { result: string; trace: Array<Record<string, unknown>> };
      expect(listedValue.result).toContain("export const alpha = 1;");
      expect(listedValue.trace).toEqual([{ op: "tool", tool: "read", allowed: true, chars: listedValue.result.length }].map((entry) => ({ ...entry, chars: expect.any(Number) })));
      // A surface tool the agent does not list is refused, mirroring the auto guard.
      const unlisted = await executeTool(call("anima_exec", { steps: [{ tool: "grep", args: { pattern: "export", path: "a.ts" } }] }), {
        cwd: fx.allowed, agentName: "fixture",
        policy: { allowedRoots: [fx.allowed], allowedTools: ["read", "anima_exec"], enforce: "warn" },
      });
      expect(unlisted).toContain("Error:");
      expect(unlisted).toContain("not in allowedTools");
      const notListed = await executeTool(call("anima_exec", { steps: [{ tool: "read", args: { path: "a.ts" } }] }), {
        cwd: fx.allowed, agentName: "fixture",
        policy: { allowedRoots: [fx.allowed], allowedTools: ["read"], enforce: "warn" },
      });
      expect(notListed).toContain("Error:");
      expect(notListed).toContain("allowedTools");
    } finally {
      fx.cleanup();
    }
  });

  test("[AC-3] a step is denied exactly as a direct call would be, and the trace shows it", async () => {
    const fx = fixture();
    try {
      const logs: unknown[] = [];
      const program = {
        result: "kept",
        steps: [
          { tool: "read", args: { path: "a.ts" }, save: "a" },
          { tool: "read", args: { path: join(fx.outside, "secret.ts") }, save: "leak" },
          { pick: ["a"], where: "^export", save: "kept" },
        ],
      };
      const direct = await executeTool(call("read", { path: join(fx.outside, "secret.ts") }), {
        cwd: fx.allowed, agentName: "fixture", policy: policyWith("block", [fx.allowed]),
      });
      const out = await executeTool(call("anima_exec", program), {
        cwd: fx.allowed, agentName: "fixture", policy: policyWith("block", [fx.allowed]),
        logViolation: (record) => logs.push(record),
      });
      const parsed = JSON.parse(out) as { result: string; trace: Array<Record<string, unknown>> };
      expect(parsed.result).not.toContain("secret");
      expect(parsed.trace.map((entry) => entry.allowed)).toEqual([true, false, true]);
      expect(String(parsed.trace[1]!.error)).toBe(direct);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({ event: "policy_violation", agent: "fixture", tool: "read", rule: "outside-roots" });
    } finally {
      fx.cleanup();
    }
  });

  test("[AC-4] off by default, and cancellation stops before the next step", async () => {
    const fx = fixture();
    try {
      expect(buildToolDefinitions(["read", "grep"]).some((d) => d.name === "anima_exec")).toBe(false);
      expect(buildToolDefinitions(["anima_exec"]).map((d) => d.name)).toEqual(["anima_exec"]);

      const controller = new AbortController();
      controller.abort();
      const out = await executeTool(call("anima_exec", {
        steps: [{ tool: "read", args: { path: "a.ts" } }, { tool: "read", args: { path: "b.ts" } }],
      }), {
        cwd: fx.allowed, agentName: "fixture", policy: policyWith("block", [fx.allowed]),
        signal: controller.signal,
      });
      expect(out).toContain("Error:");
      expect(out).toContain("aborted");
    } finally {
      fx.cleanup();
    }
  });

  test("[AC-5] bounds the advertised object form, the matcher and cumulative expansion", async () => {
    const fx = fixture();
    try {
      const opts = { cwd: fx.allowed, agentName: "fixture", policy: policyWith("block", [fx.allowed]) };

      // The published schema sends `steps` as an object, so the size bound must apply to that form too.
      const big = await executeTool(call("anima_exec", {
        steps: [{ tool: "read", args: { path: "a.ts" } }], filler: "x".repeat(20_000),
      }), opts);
      expect(big).toContain("Error:");
      expect(big).toContain("longer than");
      // And the object form is bounded by the interpreter itself, not only by the argument-text pre-check.
      const direct = await runCodeMode({
        steps: [{ tool: "read", args: { path: "a.ts" } }], filler: "x".repeat(MAX_PROGRAM_CHARS),
      }, { cwd: fx.allowed, agentName: "fixture", policy: policyWith("block", [fx.allowed]) });
      expect(direct).toContain("longer than");

      // The matcher is a bounded literal language: an over-long pattern is refused before any scan.
      const longWhere = await executeTool(call("anima_exec", {
        steps: [{ tool: "read", args: { path: "a.ts" }, save: "a" }, { pick: ["a"], where: "x".repeat(300) }],
      }), opts);
      expect(longWhere).toContain("Error:");

      // Matching is literal (a `(` is a character, not a regex), with `^` and `$` as the only anchors.
      const anchored = await executeTool(call("anima_exec", {
        steps: [{ tool: "read", args: { path: "a.ts" }, save: "a" }, { pick: ["a"], where: "^const" }],
      }), opts);
      expect((JSON.parse(anchored) as { result: string }).result).toBe("const hidden = 2;");
      const literal = await executeTool(call("anima_exec", {
        steps: [{ tool: "read", args: { path: "c.ts" }, save: "c" }, { pick: ["c"], where: "(" }],
      }), opts);
      expect((JSON.parse(literal) as { result: string }).result).toBe("call (alpha) now");

      // Cumulative materialization is bounded: repeating a saved value past the budget fails closed
      // instead of only truncating the returned value.
      const repeated = await executeTool(call("anima_exec", {
        steps: [
          { tool: "read", args: { path: "big.txt" }, save: "a" },
          { join: Array.from({ length: 80 }, () => "a"), sep: "", save: "j" },
        ],
      }), opts);
      expect(repeated).toContain("Error:");
      expect(repeated).toContain("expanded beyond");
    } finally {
      fx.cleanup();
    }
  });

  test("[AC-6] returns the saved value the program names, not always the last step", async () => {
    const fx = fixture();
    try {
      const out = await executeTool(call("anima_exec", {
        result: "first",
        steps: [
          { tool: "read", args: { path: "a.ts" }, save: "first" },
          { tool: "read", args: { path: "b.ts" }, save: "second" },
        ],
      }), { cwd: fx.allowed, agentName: "fixture", policy: policyWith("block", [fx.allowed]) });
      const parsed = JSON.parse(out) as { result: string };
      expect(parsed.result).toContain("alpha");
      expect(parsed.result).not.toContain("beta");
    } finally {
      fx.cleanup();
    }
  });

  test("[AC-7] a refused step is flagged, and its error text is never returned as data", async () => {
    const fx = fixture();
    try {
      const opts = { cwd: fx.allowed, agentName: "fixture", policy: policyWith("block", [fx.allowed]) };
      const refused = await executeTool(call("anima_exec", {
        result: "kept",
        steps: [
          { tool: "read", args: { path: "a.ts" }, save: "a" },
          { tool: "read", args: { path: join(fx.outside, "secret.ts") }, save: "leak" },
          { pick: ["a"], where: "^export", save: "kept" },
        ],
      }), opts);
      const parsed = JSON.parse(refused) as {
        result: string; ok: boolean; refused: number[]; trace: Array<Record<string, unknown>>;
      };
      // The returned value is the derived data, never the refusal text mixed in as if it were a result.
      expect(parsed.result).toBe("export const alpha = 1;");
      expect(parsed.ok).toBe(false);
      expect(parsed.refused).toEqual([2]);
      // The failure is visible in the structured result, not only to a reader of `trace`.
      expect(String(parsed.trace[1]!.error)).toContain("Error:");

      // A refused step saves nothing, so its error text cannot be picked, joined or returned as data.
      const useRefused = await executeTool(call("anima_exec", {
        result: "leak",
        steps: [{ tool: "read", args: { path: join(fx.outside, "secret.ts") }, save: "leak" }],
      }), opts);
      expect(useRefused).toContain("Error:");
      expect(useRefused).toContain("no saved value named leak");

      // A program whose steps all succeed is marked ok.
      const clean = await executeTool(call("anima_exec", {
        result: "kept",
        steps: [
          { tool: "read", args: { path: "a.ts" }, save: "a" },
          { pick: ["a"], where: "^export", save: "kept" },
        ],
      }), opts);
      const cleanParsed = JSON.parse(clean) as { result: string; ok: boolean; refused: number[] };
      expect(cleanParsed.ok).toBe(true);
      expect(cleanParsed.refused).toEqual([]);
      expect(cleanParsed.result).toBe("export const alpha = 1;");
    } finally {
      fx.cleanup();
    }
  });

  test("[AC-8] the returned value is cut at the one documented cap", async () => {
    const fx = fixture();
    try {
      const opts = { cwd: fx.allowed, agentName: "fixture", policy: policyWith("block", [fx.allowed]) };
      // big.txt is larger than the saved-value cap, so the returned value is cut at that same cap —
      // there is no larger, unreachable result cap behind it.
      const out = await executeTool(call("anima_exec", {
        result: "big",
        steps: [{ tool: "read", args: { path: "big.txt" }, save: "big" }],
      }), opts);
      const parsed = JSON.parse(out) as { result: string };
      expect(parsed.result).toContain("[truncated");
      expect(parsed.result.length).toBeLessThanOrEqual(MAX_SAVED_CHARS + 64);
      expect(MAX_RESULT_CHARS).toBe(MAX_SAVED_CHARS);
    } finally {
      fx.cleanup();
    }
  });

  test("[AC-9] a catastrophic-backtracking pattern is a literal, so a pick cannot block the event loop", async () => {
    const fx = fixture();
    try {
      const opts = { cwd: fx.allowed, agentName: "fixture", policy: policyWith("block", [fx.allowed]) };
      // The reviewer's repro was a `where` of `^(a+)+$` over `'a'.repeat(30)+'!'`, which backtracks
      // exponentially. Here `where` is a literal string, so the 7,000-character line is one linear scan.
      const started = performance.now();
      const out = await executeTool(call("anima_exec", {
        result: "kept",
        steps: [
          { tool: "read", args: { path: "redos.txt" }, save: "redos" },
          { pick: ["redos"], where: "^(a+)+$", save: "kept" },
        ],
      }), opts);
      const elapsed = performance.now() - started;
      const parsed = JSON.parse(out) as { result: string; ok: boolean };
      expect(parsed.ok).toBe(true);
      expect(parsed.result).toBe("");
      // Generous against CI noise, far below the ~480 ms the same pattern takes as a regex in Bun.
      expect(elapsed).toBeLessThan(250);
    } finally {
      fx.cleanup();
    }
  });
});
