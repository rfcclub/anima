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

function toolCall(name: string): ProviderResponse {
  return {
    message: { role: "assistant", content: null },
    tool_calls: [{ id: "call-1", name, arguments: "{}" }],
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

  test("stops a run at the first tool call", async () => {
    let yieldedAfterToolCall = 0;
    let activations = 0;
    const provider: Provider = {
      name: "streaming",
      query() {
        return (async function* () {
          activations++;
          yield { type: "tool_call" as const, tool_call: { id: "c1", name: ACTIVATE_TOOL, arguments: "{}" } };
          // Anything after the first tool call must not be read or executed.
          yieldedAfterToolCall++;
          yield { type: "text" as const, content: "second chunk" };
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
    expect(yieldedAfterToolCall).toBe(0);
    expect(report.queries[0]!.activated).toBe(2);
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
        return toolCall("recall_search");
      },
    };

    const report = await runSkillActivationEval({
      skill: { ...SKILL, tool: "recall_search" },
      evalSet: [{ query: "what did we decide", should_trigger: true }],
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
