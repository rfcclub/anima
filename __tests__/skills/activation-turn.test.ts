import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CartridgeRegistry } from "../../src/cartridge/registry";
import { TurnRunner } from "../../src/agents/turn-runner";
import { hashDescription } from "../../src/skills/eval";
import { evalResultKey, skillEvalPath, type StoredSkillEval } from "../../src/skills/eval-store";
import {
  ACTIVATE_TOOL,
  activationToolDefinition,
  createSkillCatalogBuilder,
} from "../../src/skills/activation";
import type { Provider, ProviderRequest, ProviderResponse } from "../../src/providers/interface";

const DESCRIPTION = "Query long-term memory before answering a question about past decisions.";
const BODY = "RECALL SKILL BODY: call anima_recall before answering.";

async function setup(storeResult: boolean): Promise<{ registry: CartridgeRegistry; skillPath: string }> {
  const root = await mkdtemp(join(tmpdir(), "skill-activation-turn-"));
  const skills = join(root, "skills");
  const shared = join(root, "cartridges", "shared");
  await mkdir(skills, { recursive: true });
  await mkdir(shared, { recursive: true });
  const skillPath = join(skills, "recall-history.md");
  await writeFile(skillPath, `---\ntype: skill\nname: recall-history\ndescription: ${DESCRIPTION}\n---\n\n${BODY}\n`);
  await writeFile(
    join(shared, "engineering.md"),
    `---\ncategory: craft\nkind: kernel\nname: engineering\nguides:\n  - name: recall-history\n    activation: on-demand\n---\n\n# Engineering\n`,
  );
  if (storeResult) {
    // The session keys a stored result by the turn's provider and model.
    const stored: StoredSkillEval = {
      version: 1,
      results: { [evalResultKey("model-a", "fake")]: { description_hash: hashDescription(DESCRIPTION), passed: true, evaluated_at: "2026-11-26T00:00:00.000Z" } },
    };
    await writeFile(skillEvalPath(skillPath), `${JSON.stringify(stored)}\n`);
  }
  return {
    registry: new CartridgeRegistry({ projectRoot: root, globalRoot: "/nonexistent", colonyRoot: "/nonexistent" }),
    skillPath,
  };
}

/** Expand the cartridge the way a turn does: the served catalog lines are collected as it goes. */
async function expandWithCatalog(registry: CartridgeRegistry) {
  const catalog = createSkillCatalogBuilder();
  const entry = (await registry.list("tester")).find((candidate) => candidate.name === "engineering")!;
  const content = await registry.expand(entry, { model: "model-a", provider: "fake", catalog });
  return { content, catalog: catalog.build() };
}

/** A provider that asks for the skill body, exactly as the measured model would. */
function activatingProvider(requests: ProviderRequest[], name = "recall-history"): Provider {
  return {
    name: "fake",
    async query(request: ProviderRequest): Promise<ProviderResponse> {
      // Keep the request for assertions but drop the guard function: auto mode hands
      // one in, and it is not structured-cloneable.
      const { canUseTool: _guard, ...rest } = request;
      requests.push(structuredClone(rest) as ProviderRequest);
      if (request.messages.some((message) => message.role === "tool")) {
        return { message: { role: "assistant", content: "recalled" } };
      }
      return {
        message: { role: "assistant", content: null },
        tool_calls: [{ id: "c1", name: ACTIVATE_TOOL, arguments: JSON.stringify({ name }) }],
      };
    },
  };
}

describe("a catalog line always comes with a way to load its body", () => {
  test("an on-demand skill without an activation path stays inline", async () => {
    const { registry } = await setup(true);
    const entry = (await registry.list("tester")).find((candidate) => candidate.name === "engineering")!;
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (message: unknown) => { warnings.push(String(message)); };
    let content: string;
    try {
      content = await registry.expand(entry, { model: "model-a" });
    } finally {
      console.warn = original;
    }

    expect(content).toContain(BODY);
    expect(warnings.some((warning) => warning.includes("recall-history"))).toBe(true);
  });
});

describe("catalog to provider call to returned body", () => {
  test("the turn offers the activation tool and returns the served skill body", async () => {
    const { registry } = await setup(true);
    const { content, catalog } = await expandWithCatalog(registry);
    expect(content).not.toContain(BODY);
    expect(catalog?.names).toEqual(["recall-history"]);

    const requests: ProviderRequest[] = [];
    const events: string[] = [];
    const runner = new TurnRunner().run({
      provider: activatingProvider(requests),
      messages: [{ role: "user", content: "what did we decide about the retry budget" }],
      tools: [activationToolDefinition(catalog!)],
      policy: null,
      agentName: "tester",
      cwd: process.cwd(),
      mode: "plan",
      model: "model-a",
      skillCatalog: catalog,
      limits: { maxIterations: 4 },
      onEvent: (event) => events.push(event.type),
    });

    for await (const event of runner) {
      if (event.type === "tool-result") {
        expect(event.blocked).toBe(false);
        expect(event.result).toContain(BODY);
      }
    }

    // The provider saw the activation tool and the body came back as the tool result.
    expect((requests[0]!.tools ?? []).map((tool) => tool.name)).toContain(ACTIVATE_TOOL);
    const toolTurn = requests.find((request) => request.messages.some((message) => message.role === "tool"));
    expect(String(toolTurn!.messages.at(-1)!.content)).toContain(BODY);
    expect(events).toContain("tool-result");
  });

  test("a skill this turn did not serve cannot be loaded", async () => {
    const { registry } = await setup(true);
    const { catalog } = await expandWithCatalog(registry);

    const requests: ProviderRequest[] = [];
    const results: string[] = [];
    for await (const event of new TurnRunner().run({
      provider: activatingProvider(requests, "safety-rules"),
      messages: [{ role: "user", content: "hello" }],
      tools: [activationToolDefinition(catalog!)],
      policy: null,
      agentName: "tester",
      cwd: process.cwd(),
      mode: "plan",
      skillCatalog: catalog,
      limits: { maxIterations: 4 },
    })) {
      if (event.type === "tool-result") results.push(event.result);
    }

    expect(results).toHaveLength(1);
    expect(results[0]).toContain("is not on demand in this turn");
    expect(results[0]).not.toContain(BODY);
  });
});

describe("the real session wiring offers activation for a served line", () => {
  async function runSession(
    storeResult: boolean,
    overrides: { mode?: "plan" | "auto"; allowedTools?: string[]; autoModeOptIn?: boolean } = {},
  ): Promise<{ requests: ProviderRequest[]; system: string }> {
    const { registry } = await setup(storeResult);
    const { AgentSession } = await import("../../src/agents/session");
    const { JsonlStore } = await import("../../src/memory/jsonl-store");
    const roomDir = await mkdtemp(join(tmpdir(), "skill-activation-room-"));
    const requests: ProviderRequest[] = [];
    const agent = {
      name: "tester",
      label: "Tester",
      roomDir,
      geneContent: "Core instructions.",
      soulContent: "You are Tester.",
      sessionContextFiles: [],
      additionalContent: [],
      config: {
        identity: { name: "tester", label: "Tester" },
        provider: { type: "fake", model: "model-a" },
        policy: { allowedRoots: [roomDir], readOnlyRoots: [], allowedTools: overrides.allowedTools ?? [] },
        session: {
          defaultMode: overrides.mode ?? "plan",
          autoModeOptIn: overrides.autoModeOptIn ?? false,
          compactThreshold: 0,
        },
        boot: { gene: "SOUL.md", soul: "SOUL.md", sessionContext: [] },
        cartridges: { universal: ["engineering"] },
        mcp: { servers: [] },
      },
    } as unknown as import("../../src/agents/loader").LoadedAgent;

    const session = new AgentSession({
      store: new JsonlStore(join(roomDir, "store")),
      provider: activatingProvider(requests),
      cartridgeRegistry: registry,
      cartridgeLoader: new (await import("../../src/cartridge/loader")).CartridgeLoader(),
      log: () => {},
    });
    await session.run({
      agent,
      message: "what did we decide about the retry budget",
      mode: overrides.mode ?? "plan",
      sessionId: "activation-turn",
    });
    return { requests, system: String(requests[0]!.system) };
  }

  test("an on-demand skill the turn can activate becomes a catalog line and its body is returned", async () => {
    const { requests, system } = await runSession(true);

    // The prompt carries the catalog line and a header saying how to load it, not the body.
    expect(system).toContain(`recall-history: ${DESCRIPTION}`);
    expect(system).toContain("On-demand skills");
    expect(system).toContain(ACTIVATE_TOOL);
    expect(system).not.toContain(BODY);
    // The provider was offered the tool, called it, and the body came back.
    const tools = (requests[0]!.tools ?? []).map((tool) => ("name" in tool ? tool.name : tool.name));
    expect(tools).toContain(ACTIVATE_TOOL);
    const toolTurn = requests.find((request) => request.messages.some((message) => message.role === "tool"));
    expect(String(toolTurn!.messages.at(-1)!.content)).toContain(BODY);
  });

  test("in auto mode the activation tool is not blocked as undeclared", async () => {
    // The session creates its auto guard after cartridge expansion served the catalog
    // line, so the guard must allow activate_skill: otherwise the served skill can
    // never be loaded in auto mode.
    const { requests, system } = await runSession(true, { mode: "auto", allowedTools: [], autoModeOptIn: true });
    // The line was served, so the auto guard has to let its tool through.
    expect(system).toContain(`recall-history: ${DESCRIPTION}`);

    // The provider called the activation tool and got the body back as a tool result
    // instead of a "tool blocked" error from the auto guard.
    const toolTurn = requests.find((request) => request.messages.some((message) => message.role === "tool"));
    expect(toolTurn).toBeDefined();
    const result = String(toolTurn!.messages.at(-1)!.content);
    expect(result).toContain(BODY);
    expect(result).not.toContain("blocked");
  });

  test("without a passing eval the body stays in the prompt and no activation tool is offered", async () => {
    const { requests, system } = await runSession(false);

    expect(system).toContain(BODY);
    const tools = (requests[0]!.tools ?? []).map((tool) => ("name" in tool ? tool.name : tool.name));
    expect(tools).not.toContain(ACTIVATE_TOOL);
  });
});
