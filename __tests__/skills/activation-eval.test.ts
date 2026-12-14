import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { ACTIVATE_TOOL, runSkillActivationEval, type SkillEvalQuery } from "../../src/skills/eval";
import type { Provider, ProviderRequest, ProviderResponse } from "../../src/providers/interface";

const SKILL = {
  name: "recall-history",
  description: "Query long-term memory before answering a question about past decisions.",
};

const EVAL_SET: SkillEvalQuery[] = [
  { query: "what did we decide about the retry budget", should_trigger: true },
  { query: "why did the schema change last spring", should_trigger: true },
  { query: "write a function that reverses a string", should_trigger: false },
  { query: "summarize this paragraph", should_trigger: false },
];

/** The queries (as a prefix) the fake provider activates the skill for. */
const ACTIVATES_FOR = ["what did we decide", "why did the schema"];

function toolCall(name: string, args: Record<string, unknown> = { name: SKILL.name }): ProviderResponse {
  return {
    message: { role: "assistant", content: null },
    tool_calls: [{ id: "call-1", name, arguments: JSON.stringify(args) }],
  };
}

function fakeProvider(requests: ProviderRequest[]): Provider {
  return {
    name: "fake",
    async query(request: ProviderRequest): Promise<ProviderResponse> {
      requests.push(request);
      const last = request.messages[request.messages.length - 1];
      const text = typeof last?.content === "string" ? last.content : "";
      return ACTIVATES_FOR.some((prefix) => text.startsWith(prefix))
        ? toolCall(ACTIVATE_TOOL)
        : { message: { role: "assistant", content: "Here is an answer." } };
    },
  };
}

describe("skill activation eval runner", () => {
  test("reports exactly the queries the provider activates on", async () => {
    const requests: ProviderRequest[] = [];
    const report = await runSkillActivationEval({
      skill: SKILL,
      evalSet: EVAL_SET,
      provider: fakeProvider(requests),
      agent: "tester",
      model: "model-a",
      runsPerQuery: 3,
    });

    expect(report.queries.map((query) => [query.query, query.activated, query.activation_rate, query.pass])).toEqual([
      [EVAL_SET[0]!.query, 3, 1, true],
      [EVAL_SET[1]!.query, 3, 1, true],
      [EVAL_SET[2]!.query, 0, 0, true],
      [EVAL_SET[3]!.query, 0, 0, true],
    ]);
    expect(report.passed).toBe(true);
    expect(report.redundant).toBe(false);
    expect(report.model).toBe("model-a");
    expect(report.runs_per_query).toBe(3);
    expect(report.summary).toEqual({
      positives_passing: 2,
      positives_total: 2,
      negatives_passing: 2,
      negatives_total: 2,
    });
  });

  test("offers the agent the catalog (name and description) and the activation tool", async () => {
    const requests: ProviderRequest[] = [];
    await runSkillActivationEval({
      skill: SKILL,
      evalSet: [EVAL_SET[0]!],
      provider: fakeProvider(requests),
      agent: "tester",
      model: "model-a",
      runsPerQuery: 2,
    });

    expect(requests).toHaveLength(2);
    expect(requests[0]!.system).toContain(SKILL.name);
    expect(requests[0]!.system).toContain(SKILL.description);
    expect(requests[0]!.system).not.toContain("SKILL BODY");
    const tools = (requests[0]!.tools ?? []).map((tool) =>
      "name" in tool ? tool.name : (tool as { name: string }).name);
    expect(tools).toContain(ACTIVATE_TOOL);
    expect(requests[0]!.model).toBe("model-a");
    expect(requests[0]!.messages).toHaveLength(1);
  });

  test("stops a run at its first tool call: later calls are never classified", async () => {
    let activations = 0;
    const provider: Provider = {
      name: "streaming",
      query() {
        return (async function* () {
          activations++;
          yield {
            type: "tool_call" as const,
            tool_call: { id: "c1", name: ACTIVATE_TOOL, arguments: JSON.stringify({ name: SKILL.name }) },
          };
          // A stream is read to its end so a trailing usage chunk (a provider
          // substituting its model) is not lost, but a second tool call is never
          // classified: the first call is the run's outcome.
          yield { type: "tool_call" as const, tool_call: { id: "c2", name: "read", arguments: "{}" } };
        })();
      },
    };

    const report = await runSkillActivationEval({
      skill: SKILL,
      evalSet: [{ query: "what did we decide", should_trigger: true }],
      provider,
      agent: "tester",
      model: "model-a",
      runsPerQuery: 2,
    });

    expect(activations).toBe(2);
    expect(report.queries[0]).toMatchObject({ activated: 2, other: 0, direct_tool: 0 });
  });

  test("a streamed run that never emits a tool call is stopped at the run deadline", async () => {
    // A provider that streams without ever finishing would hang the eval; the run
    // deadline ends it and the measurement is reported as unfinished, never as a pass.
    const provider: Provider = {
      name: "hanging",
      query() {
        return (async function* () {
          yield { type: "text" as const, content: "thinking" };
          await new Promise(() => {});
        })();
      },
    };

    const started = Date.now();
    const report = await runSkillActivationEval({
      skill: SKILL,
      evalSet: [
        { query: "what did we decide", should_trigger: true },
        { query: "write a function that reverses a string", should_trigger: false },
      ],
      provider,
      agent: "tester",
      model: "model-a",
      runsPerQuery: 1,
      runTimeoutMs: 20,
    });

    expect(Date.now() - started).toBeLessThan(5000);
    expect(report.timed_out_runs).toBe(2);
    expect(report.queries.every((query) => query.timed_out === 1 && query.pass === false)).toBe(true);
    expect(report.passed).toBe(false);
  });

  test("a non-streamed run that never answers is stopped at the run deadline", async () => {
    const provider: Provider = {
      name: "hanging",
      query() {
        return new Promise<ProviderResponse>(() => {});
      },
    };

    const report = await runSkillActivationEval({
      skill: SKILL,
      evalSet: [{ query: "what did we decide", should_trigger: true }],
      provider,
      agent: "tester",
      model: "model-a",
      runsPerQuery: 1,
      runTimeoutMs: 20,
    });

    expect(report.timed_out_runs).toBe(1);
    expect(report.passed).toBe(false);
  });

  test("an aborted eval stops a stream mid-run and leaves it incomplete", async () => {
    const controller = new AbortController();
    let yielded = 0;
    const provider: Provider = {
      name: "endless",
      query() {
        return (async function* () {
          for (;;) {
            yielded++;
            // Abort from inside the stream: the runner must notice and stop reading.
            if (yielded === 2) controller.abort();
            yield { type: "text" as const, content: "chunk" };
          }
        })();
      },
    };

    const report = await runSkillActivationEval({
      skill: SKILL,
      evalSet: [
        { query: "what did we decide", should_trigger: true },
        { query: "write a function that reverses a string", should_trigger: false },
      ],
      provider,
      agent: "tester",
      model: "model-a",
      runsPerQuery: 2,
      signal: controller.signal,
    });

    expect(yielded).toBeLessThan(10);
    expect(report.queries.every((query) => query.runs === 0 || query.pass === false)).toBe(true);
    expect(report.passed).toBe(false);
  });

  test("a run budget caps the model calls and reports the runs it made", async () => {
    const requests: ProviderRequest[] = [];
    const report = await runSkillActivationEval({
      skill: SKILL,
      evalSet: EVAL_SET,
      provider: fakeProvider(requests),
      agent: "tester",
      model: "model-a",
      runsPerQuery: 3,
      maxRuns: 5,
    });

    expect(requests).toHaveLength(5);
    expect(report.queries.reduce((sum, query) => sum + query.runs, 0)).toBe(5);
    expect(report.passed).toBe(false);
  });

  test("a wrapper skill whose tool is called directly is redundant", async () => {
    const requests: ProviderRequest[] = [];
    const provider: Provider = {
      name: "fake",
      async query(request: ProviderRequest): Promise<ProviderResponse> {
        requests.push(request);
        const last = request.messages[request.messages.length - 1];
        const text = typeof last?.content === "string" ? last.content : "";
        // The agent calls the wrapper's tool directly instead of loading the skill.
        return text.startsWith("what did we decide")
          ? toolCall("recall_search")
          : { message: { role: "assistant", content: "Here is an answer." } };
      },
    };

    const report = await runSkillActivationEval({
      skill: { ...SKILL, tool: "recall_search" },
      evalSet: [
        { query: "what did we decide", should_trigger: true },
        { query: "write a function that reverses a string", should_trigger: false },
      ],
      provider,
      agent: "tester",
      model: "model-a",
      runsPerQuery: 3,
    });

    expect(report.queries[0]).toMatchObject({ activated: 0, direct_tool: 3, other: 0, activation_rate: 1, pass: true });
    expect(report.passed).toBe(true);
    expect(report.redundant).toBe(true);
    expect(requests[0]!.tools?.map((tool) => tool.name)).toContain("recall_search");
  });

  test("a wrapper skill is redundant as soon as its tool is called directly, even at equal counts", async () => {
    // One run loads the skill, one calls the wrapper's tool directly: the tool is
    // reached without the skill half the time, so the skill is already a redundant step.
    let call = 0;
    const provider: Provider = {
      name: "fake",
      async query(): Promise<ProviderResponse> {
        call++;
        return call === 1
          ? toolCall(ACTIVATE_TOOL)
          : toolCall("recall_search");
      },
    };

    const report = await runSkillActivationEval({
      skill: { ...SKILL, tool: "recall_search" },
      evalSet: [
        { query: "what did we decide", should_trigger: true },
        { query: "write a function that reverses a string", should_trigger: true },
      ],
      provider,
      agent: "tester",
      model: "model-a",
      runsPerQuery: 1,
    });

    expect(report.queries.reduce((sum, query) => sum + query.activated, 0)).toBe(1);
    expect(report.queries.reduce((sum, query) => sum + query.direct_tool, 0)).toBe(1);
    expect(report.redundant).toBe(true);
  });

  test("a provider that rejects a run leaves it unfinished instead of crashing the eval", async () => {
    // A provider that throws — synchronously or as a rejection — must not take the
    // whole eval down: the run is reported as unfinished and can never pass.
    let call = 0;
    const provider: Provider = {
      name: "broken",
      query(request: ProviderRequest): Promise<ProviderResponse> {
        call++;
        if (call === 1) throw new Error("sync boom");
        return Promise.reject(new Error(`boom for ${String(request.model)}`));
      },
    };

    const report = await runSkillActivationEval({
      skill: SKILL,
      evalSet: [
        { query: "what did we decide", should_trigger: true },
        { query: "write a function that reverses a string", should_trigger: false },
      ],
      provider,
      agent: "tester",
      model: "model-a",
      runsPerQuery: 2,
    });

    expect(call).toBe(4);
    expect(report.queries.every((query) => query.activated === 0 && query.pass === false)).toBe(true);
    expect(report.timed_out_runs).toBe(4);
    expect(report.passed).toBe(false);
  });

  test("an unrelated tool call counts as neither", async () => {
    const provider: Provider = {
      name: "fake",
      async query(): Promise<ProviderResponse> {
        return toolCall("read");
      },
    };

    const report = await runSkillActivationEval({
      skill: SKILL,
      evalSet: [{ query: "what did we decide", should_trigger: true }],
      provider,
      agent: "tester",
      model: "model-a",
      runsPerQuery: 3,
    });

    expect(report.queries[0]).toMatchObject({ activated: 0, direct_tool: 0, other: 3, activation_rate: 0, pass: false });
    expect(report.redundant).toBe(false);
  });

  test("an activation of a different skill is not an activation of the measured one", async () => {
    const provider: Provider = {
      name: "fake",
      async query(): Promise<ProviderResponse> {
        return toolCall(ACTIVATE_TOOL, { name: "some-other-skill" });
      },
    };

    const report = await runSkillActivationEval({
      skill: SKILL,
      evalSet: [{ query: "what did we decide", should_trigger: true }],
      provider,
      agent: "tester",
      model: "model-a",
      runsPerQuery: 3,
    });

    expect(report.queries[0]).toMatchObject({ activated: 0, direct_tool: 0, other: 3, pass: false });
  });

  test("only the first tool call counts: an unrelated call followed by an activation is not one", async () => {
    const provider: Provider = {
      name: "fake",
      async query(): Promise<ProviderResponse> {
        return {
          message: { role: "assistant", content: null },
          tool_calls: [
            { id: "c1", name: "read", arguments: "{}" },
            { id: "c2", name: ACTIVATE_TOOL, arguments: JSON.stringify({ name: SKILL.name }) },
          ],
        };
      },
    };

    const report = await runSkillActivationEval({
      skill: SKILL,
      evalSet: [{ query: "what did we decide", should_trigger: true }],
      provider,
      agent: "tester",
      model: "model-a",
      runsPerQuery: 3,
    });

    expect(report.queries[0]).toMatchObject({ activated: 0, direct_tool: 0, other: 3, pass: false });
  });

  test("the streamed and non-streamed paths agree on the first-call rule", async () => {
    const calls = [
      { id: "c1", name: "read", arguments: "{}" },
      { id: "c2", name: ACTIVATE_TOOL, arguments: JSON.stringify({ name: SKILL.name }) },
    ];
    const streamed: Provider = {
      name: "streaming",
      query() {
        return (async function* () {
          yield { type: "tool_call" as const, tool_call: calls[0]! };
          yield { type: "tool_call" as const, tool_call: calls[1]! };
        })();
      },
    };
    const plain: Provider = {
      name: "plain",
      async query(): Promise<ProviderResponse> {
        return { message: { role: "assistant", content: null }, tool_calls: calls };
      },
    };

    const options = {
      skill: SKILL,
      evalSet: [{ query: "what did we decide", should_trigger: true }],
      agent: "tester",
      model: "model-a",
      runsPerQuery: 2,
    } as const;
    const a = await runSkillActivationEval({ ...options, provider: streamed });
    const b = await runSkillActivationEval({ ...options, provider: plain });

    expect(a.queries[0]!.other).toBe(b.queries[0]!.other);
    expect(a.queries[0]!.activated).toBe(b.queries[0]!.activated);
    expect(a.queries[0]!.pass).toBe(b.queries[0]!.pass);
  });

  test("a negative-only set never passes: it demonstrates no activation at all", async () => {
    const report = await runSkillActivationEval({
      skill: SKILL,
      evalSet: [{ query: "write a function that reverses a string", should_trigger: false }],
      provider: fakeProvider([]),
      agent: "tester",
      model: "model-a",
      runsPerQuery: 3,
    });

    expect(report.complete_evidence).toBe(false);
    expect(report.passed).toBe(false);
  });

  test("an answer from another model earns no receipt", async () => {
    const provider: Provider = {
      name: "fake",
      async query(request: ProviderRequest): Promise<ProviderResponse> {
        const last = request.messages[request.messages.length - 1];
        const text = typeof last?.content === "string" ? last.content : "";
        const activates = ACTIVATES_FOR.some((prefix) => text.startsWith(prefix));
        return {
          ...(activates ? toolCall(ACTIVATE_TOOL) : { message: { role: "assistant" as const, content: "answer" } }),
          usage: { input_tokens: 1, output_tokens: 1, model: "fallback-model" },
        };
      },
    };

    const report = await runSkillActivationEval({
      skill: SKILL,
      evalSet: EVAL_SET,
      provider,
      agent: "tester",
      model: "model-a",
      runsPerQuery: 3,
    });

    expect(report.model_mismatch).toBe(true);
    expect(report.observed_models).toEqual(["fallback-model"]);
    expect(report.passed).toBe(false);
  });

  test("a streamed answer from another model earns no receipt", async () => {
    // The streamed path must read the final usage chunk too: a provider that streams a
    // fallback model's answer must not earn a receipt for the configured model.
    const provider: Provider = {
      name: "streaming",
      query() {
        return (async function* () {
          yield { type: "text" as const, content: "answer" };
          yield { type: "text" as const, content: "", usage: { input_tokens: 1, output_tokens: 1, model: "fallback-model" } };
        })();
      },
    };

    const report = await runSkillActivationEval({
      skill: SKILL,
      evalSet: EVAL_SET,
      provider,
      agent: "tester",
      model: "model-a",
      runsPerQuery: 1,
    });

    expect(report.model_mismatch).toBe(true);
    expect(report.observed_models).toEqual(["fallback-model"]);
    expect(report.passed).toBe(false);
  });

  test("a wrapper skill whose own tool is named activate_skill still counts direct calls as direct", async () => {
    // A wrapper skill can exist to make the agent call a tool that happens to be called
    // activate_skill; that call is the tool, not an activation of the measured skill.
    const provider: Provider = {
      name: "fake",
      async query(): Promise<ProviderResponse> {
        return toolCall(ACTIVATE_TOOL, {});
      },
    };

    const report = await runSkillActivationEval({
      skill: { ...SKILL, tool: ACTIVATE_TOOL },
      evalSet: [{ query: "what did we decide", should_trigger: true }],
      provider,
      agent: "tester",
      model: "model-a",
      runsPerQuery: 3,
    });

    expect(report.queries[0]).toMatchObject({ activated: 0, direct_tool: 3, other: 0 });
    expect(report.redundant).toBe(true);
  });

  test("the wrapper's tool is offered with a neutral description, not a memory one", async () => {
    const requests: ProviderRequest[] = [];
    await runSkillActivationEval({
      skill: { ...SKILL, tool: "deploy_preview" },
      evalSet: [{ query: "what did we decide", should_trigger: true }],
      provider: {
        name: "fake",
        async query(request: ProviderRequest): Promise<ProviderResponse> {
          requests.push(request);
          return { message: { role: "assistant", content: "answer" } };
        },
      },
      agent: "tester",
      model: "model-a",
      runsPerQuery: 1,
    });

    const tool = (requests[0]!.tools ?? []).find((entry) => entry.name === "deploy_preview");
    expect(tool).toBeDefined();
    expect(tool!.description).not.toContain("memory");
  });

  test("an eval run writes nothing to memory, inboxes or the work queue", async () => {
    const root = await mkdtemp(join(tmpdir(), "skill-eval-isolation-"));
    for (const [dir, file, body] of [
      ["memory", "store.jsonl", '{"scope":"identity"}\n'],
      ["inbox", "cleo.json", '{"unread":1}\n'],
      ["work", "queue.json", '{"pending":2}\n'],
    ] as const) {
      await mkdir(join(root, dir), { recursive: true });
      await writeFile(join(root, dir, file), body);
    }
    const before = await snapshot(root);

    await runSkillActivationEval({
      skill: SKILL,
      evalSet: EVAL_SET,
      provider: fakeProvider([]),
      agent: "tester",
      model: "model-a",
      runsPerQuery: 3,
    });

    expect(await snapshot(root)).toEqual(before);
  });

  test("a fractional runsPerQuery is floored so the per-query pass check can hold", async () => {
    // 3.7 unfloored runs 4 times but reports runs_per_query 3.7, so runs ===
    // runsPerQuery never holds and every query fails its pass check.
    const requests: ProviderRequest[] = [];
    const report = await runSkillActivationEval({
      skill: SKILL,
      evalSet: [EVAL_SET[0]!],
      provider: fakeProvider(requests),
      agent: "tester",
      model: "model-a",
      runsPerQuery: 3.7,
    });

    expect(report.runs_per_query).toBe(3);
    expect(report.queries[0]).toMatchObject({ runs: 3, pass: true });
  });

  test("a non-finite runsPerQuery falls back to the default instead of running forever", async () => {
    const report = await runSkillActivationEval({
      skill: SKILL,
      evalSet: [EVAL_SET[0]!],
      provider: fakeProvider([]),
      agent: "tester",
      model: "model-a",
      runsPerQuery: Number.POSITIVE_INFINITY,
    });

    expect(report.runs_per_query).toBe(3);
    expect(report.queries[0]!.runs).toBe(3);
  });

  test("a sub-one runsPerQuery still runs once per query", async () => {
    const report = await runSkillActivationEval({
      skill: SKILL,
      evalSet: [EVAL_SET[0]!],
      provider: fakeProvider([]),
      agent: "tester",
      model: "model-a",
      runsPerQuery: 0.5,
    });

    expect(report.runs_per_query).toBe(1);
    expect(report.queries[0]).toMatchObject({ runs: 1, pass: true });
  });

  test("a streamed provider error after the deadline aborts the run without crashing the eval", async () => {
    // The streamed path must treat a read error the same as a non-streamed rejection:
    // the run is unfinished and reported as timed out, never a measurement.
    const provider: Provider = {
      name: "streaming-error",
      query() {
        return (async function* () {
          yield { type: "text" as const, content: "answer" };
          throw new Error("stream boom");
        })();
      },
    };

    const report = await runSkillActivationEval({
      skill: SKILL,
      evalSet: [{ query: "what did we decide", should_trigger: true }],
      provider,
      agent: "tester",
      model: "model-a",
      runsPerQuery: 1,
    });

    expect(report.queries[0]).toMatchObject({ timed_out: 1, pass: false });
    expect(report.passed).toBe(false);
  });

  test("a streamed activation followed by a usage chunk still reports model_mismatch", async () => {
    // Provider-internal substitution can trail the first complete tool call: the
    // runner must read the whole stream to catch the model, even after activation.
    const provider: Provider = {
      name: "streaming",
      query() {
        return (async function* () {
          yield {
            type: "tool_call" as const,
            tool_call: { id: "c1", name: ACTIVATE_TOOL, arguments: JSON.stringify({ name: SKILL.name }) },
          };
          yield { type: "text" as const, content: "", usage: { input_tokens: 1, output_tokens: 1, model: "fallback-model" } };
        })();
      },
    };

    const report = await runSkillActivationEval({
      skill: SKILL,
      evalSet: [{ query: "what did we decide", should_trigger: true }],
      provider,
      agent: "tester",
      model: "model-a",
      runsPerQuery: 1,
    });

    expect(report.model_mismatch).toBe(true);
    expect(report.observed_models).toEqual(["fallback-model"]);
    expect(report.passed).toBe(false);
  });
});

async function snapshot(root: string): Promise<Array<[string, string]>> {
  const entries: Array<[string, string]> = [];
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else entries.push([relative(root, path), await readFile(path, "utf8")]);
    }
  }
  await walk(root);
  return entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}
