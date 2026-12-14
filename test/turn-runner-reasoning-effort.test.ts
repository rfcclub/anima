import { expect, test } from "bun:test";
import type { Provider, ProviderRequest, ProviderResponse } from "../src/providers/interface";
import { TurnRunner, type TurnContext } from "../src/agents/turn-runner";

// The reasoning effort a caller asks for must reach the provider request on
// every query of the turn, not only the first.

test("the turn forwards reasoningEffort to the provider request", async () => {
  const seen: ProviderRequest[] = [];
  const provider = {
    name: "fake",
    sharedSafe: true,
    async query(req: ProviderRequest): Promise<ProviderResponse> {
      seen.push(req);
      return { message: { role: "assistant", content: "done" } };
    },
  } as unknown as Provider;

  const context: TurnContext = {
    provider,
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    policy: {} as TurnContext["policy"],
    agentName: "lena",
    cwd: "/tmp",
    mode: "plan",
    reasoningEffort: "minimal",
    limits: { maxIterations: 2 },
  };
  for await (const _event of new TurnRunner().run(context)) { /* drain */ }

  expect(seen).toHaveLength(1);
  expect(seen[0]?.reasoningEffort).toBe("minimal");
});

test("the turn sends no reasoningEffort when none was asked for", async () => {
  const seen: ProviderRequest[] = [];
  const provider = {
    name: "fake",
    sharedSafe: true,
    async query(req: ProviderRequest): Promise<ProviderResponse> {
      seen.push(req);
      return { message: { role: "assistant", content: "done" } };
    },
  } as unknown as Provider;

  const context: TurnContext = {
    provider, messages: [{ role: "user", content: "hi" }], tools: [], policy: {} as TurnContext["policy"],
    agentName: "lena", cwd: "/tmp", mode: "plan", limits: { maxIterations: 2 },
  };
  for await (const _event of new TurnRunner().run(context)) { /* drain */ }

  expect(seen[0]?.reasoningEffort).toBeUndefined();
});
