import { test, expect, describe } from "bun:test";
import { DefaultPromptAssembler, reservationIndex } from "../../src/substrate/default-prompt-assembler";
import type { SubstrateView, TurnContext, AgentDefaults } from "../../src/substrate/substrate-view";
import type { RetrievalResult } from "../../src/substrate/substrate-adapter";

function makeTurnContext(overrides: Partial<TurnContext> = {}): TurnContext {
  const agentDefaults: AgentDefaults = {
    agentId: "test-agent",
    defaultScopes: ["relationship"],
  };

  return {
    agentId: "test-agent",
    runtimeRequiredScopes: ["identity_core", "current_state"],
    agentDefaults,
    cartridgePolicies: [],
    unifiedScopes: ["identity_core", "current_state", "relationship"],
    requireEvidence: false,
    ...overrides,
  };
}

function makeResult(overrides: Partial<RetrievalResult> = {}): RetrievalResult {
  return {
    id: "test-id",
    absolutePath: "/tmp/test/soul.md",
    relativePath: "soul.md",
    content: "# Identity\nI am a test agent.",
    scopesMatched: ["identity_core"],
    sourceIds: ["identity_core:0"],
    requestedBy: [],
    trust: "high",
    weight: 1.0,
    status: "ok",
    ...overrides,
  };
}

describe("DefaultPromptAssembler", () => {
  test("assembles a simple view into blocks", () => {
    const assembler = new DefaultPromptAssembler();
    const view: SubstrateView = {
      turnContext: makeTurnContext(),
      results: [
        makeResult({ content: "# Identity\nI am Test.", scopesMatched: ["identity_core"], trust: "high", weight: 1.0 }),
      ],
      estimatedTokens: 100,
      scopesCovered: ["identity_core"],
      scopesMissing: [],
      scopesEmpty: [],
      warnings: [],
    };

    const ctx = assembler.assemble(view);
    expect(ctx.blocks.length).toBe(1);
    expect(ctx.blocks[0].scope).toBe("identity_core");
    expect(ctx.blocks[0].label).toBe("Identity");
    expect(ctx.blocks[0].content).toContain("I am Test.");
    expect(ctx.truncated).toBe(false);
  });

  test("orders blocks by trust then weight", () => {
    const assembler = new DefaultPromptAssembler();
    const view: SubstrateView = {
      turnContext: makeTurnContext(),
      results: [
        makeResult({ id: "low", scopesMatched: ["project_history"], trust: "low", weight: 0.5, content: "low" }),
        makeResult({ id: "high", scopesMatched: ["identity_core"], trust: "high", weight: 1.0, content: "high" }),
        makeResult({ id: "med", scopesMatched: ["current_state"], trust: "medium", weight: 0.8, content: "medium" }),
      ],
      estimatedTokens: 50,
      scopesCovered: ["identity_core", "current_state", "project_history"],
      scopesMissing: [],
      scopesEmpty: [],
      warnings: [],
    };

    const ctx = assembler.assemble(view);
    const order = ctx.blocks.map((b) => b.trust);
    expect(order).toEqual(["high", "medium", "low"]);
  });

  test("respects prioritizeScopes option", () => {
    const assembler = new DefaultPromptAssembler();
    const view: SubstrateView = {
      turnContext: makeTurnContext(),
      results: [
        makeResult({ id: "a", scopesMatched: ["identity_core"], trust: "high", weight: 1.0, content: "id" }),
        makeResult({ id: "b", scopesMatched: ["project_history"], trust: "medium", weight: 0.8, content: "proj" }),
      ],
      estimatedTokens: 50,
      scopesCovered: ["identity_core", "project_history"],
      scopesMissing: [],
      scopesEmpty: [],
      warnings: [],
    };

    const ctx = assembler.assemble(view, { prioritizeScopes: ["project_history"] });
    expect(ctx.blocks[0].scope).toBe("project_history");
  });

  test("truncates when over token budget", () => {
    const assembler = new DefaultPromptAssembler();
    const bigContent = "x".repeat(5000); // ~1250 tokens
    const view: SubstrateView = {
      turnContext: makeTurnContext(),
      results: [
        makeResult({ id: "a", content: bigContent, scopesMatched: ["identity_core"], trust: "high", weight: 1.0 }),
        makeResult({ id: "b", content: bigContent, scopesMatched: ["project_history"], trust: "low", weight: 0.3 }),
      ],
      estimatedTokens: 2500,
      scopesCovered: ["identity_core", "project_history"],
      scopesMissing: [],
      scopesEmpty: [],
      warnings: [],
    };

    const ctx = assembler.assemble(view, { maxTokens: 200 });
    expect(ctx.blocks.length).toBe(1);
    expect(ctx.truncated).toBe(true);
    expect(ctx.warnings.some((w) => w.includes("Truncated"))).toBe(true);
  });

  test("includes evidence when includeEvidence is true", () => {
    const assembler = new DefaultPromptAssembler();
    const view: SubstrateView = {
      turnContext: makeTurnContext(),
      results: [
        makeResult({
          scopesMatched: ["project_history"],
          trust: "medium",
          weight: 0.8,
          content: "# Design\nSome design notes.",
          evidence: { confidence: 0.9, provenance: "/tmp/test" },
        }),
      ],
      estimatedTokens: 30,
      scopesCovered: ["project_history"],
      scopesMissing: [],
      scopesEmpty: [],
      warnings: [],
    };

    const without = assembler.assemble(view, { includeEvidence: false });
    expect(without.blocks[0].content).not.toContain("confidence");

    const withEvidence = assembler.assemble(view, { includeEvidence: true });
    // evidence is on the block object, formatting is tested separately
    expect(withEvidence.blocks[0].evidence?.confidence).toBe(0.9);
  });

  test("yaml format produces yaml-shaped output", () => {
    const assembler = new DefaultPromptAssembler();
    const view: SubstrateView = {
      turnContext: makeTurnContext(),
      results: [
        makeResult({ content: "# Test\nHello.", scopesMatched: ["identity_core"], trust: "high", weight: 1.0 }),
      ],
      estimatedTokens: 20,
      scopesCovered: ["identity_core"],
      scopesMissing: [],
      scopesEmpty: [],
      warnings: [],
    };

    const ctx = assembler.assemble(view, { format: "yaml" });
    expect(ctx.blocks.length).toBe(1);
    expect(ctx.totalTokens).toBeGreaterThan(0);
  });

  test("surfaces missing and empty scope warnings", () => {
    const assembler = new DefaultPromptAssembler();
    const view: SubstrateView = {
      turnContext: makeTurnContext(),
      results: [],
      estimatedTokens: 0,
      scopesCovered: [],
      scopesMissing: ["project_history"],
      scopesEmpty: ["scars"],
      warnings: [{ scope: "project_history", code: "MISSING", message: "not found", action: "continue_with_warning" }],
    };

    const ctx = assembler.assemble(view);
    expect(ctx.warnings.length).toBeGreaterThanOrEqual(2);
    expect(ctx.warnings.some((w) => w.includes("project_history"))).toBe(true);
    expect(ctx.warnings.some((w) => w.includes("scars"))).toBe(true);
  });

  test("skips non-ok results", () => {
    const assembler = new DefaultPromptAssembler();
    const view: SubstrateView = {
      turnContext: makeTurnContext(),
      results: [
        makeResult({ id: "ok", status: "ok", content: "good" }),
        makeResult({ id: "err", status: "error", content: "bad" }),
        makeResult({ id: "empty", status: "empty", content: "" }),
        makeResult({ id: "missing", status: "missing_scope", content: "" }),
      ],
      estimatedTokens: 10,
      scopesCovered: ["identity_core"],
      scopesMissing: [],
      scopesEmpty: [],
      warnings: [],
    };

    const ctx = assembler.assemble(view);
    expect(ctx.blocks.length).toBe(1);
    expect(ctx.blocks[0].id).toBeUndefined(); // blocks don't have id
  });
});


describe("DefaultPromptAssembler budget handling", () => {
  const view = (results: RetrievalResult[]): SubstrateView => ({
    turnContext: makeTurnContext(),
    results,
    estimatedTokens: 0,
    scopesCovered: [...new Set(results.flatMap((r) => r.scopesMatched))],
    scopesMissing: [],
    scopesEmpty: [],
    warnings: [],
  });
  const big = (n: number) => "x".repeat(n * 4); // about n tokens

  test("a block that does not fit is skipped and a later smaller block that fits is kept", () => {
    const ctx = new DefaultPromptAssembler().assemble(
      view([
        makeResult({ id: "a", scopesMatched: ["identity_core"], trust: "high", weight: 1, content: big(100) }),
        makeResult({ id: "b", scopesMatched: ["values"], trust: "high", weight: 0.9, content: big(900) }),
        makeResult({ id: "c", scopesMatched: ["current_state"], trust: "medium", weight: 0.5, content: big(50) }),
      ]),
      { maxTokens: 300 },
    );
    expect(ctx.blocks.map((b) => b.scope)).toEqual(["identity_core", "current_state"]);
    expect(ctx.truncated).toBe(true);
  });

  test("the truncation warning names the scopes that were dropped", () => {
    const ctx = new DefaultPromptAssembler().assemble(
      view([
        makeResult({ id: "a", scopesMatched: ["identity_core"], trust: "high", weight: 1, content: big(100) }),
        makeResult({ id: "b", scopesMatched: ["values"], trust: "high", weight: 0.9, content: big(900) }),
        makeResult({ id: "c", scopesMatched: ["scars"], trust: "medium", weight: 0.5, content: big(900) }),
      ]),
      { maxTokens: 300 },
    );
    const warning = ctx.warnings.find((w) => w.includes("Truncated")) ?? "";
    expect(warning).toContain("values");
    expect(warning).toContain("scars");
    expect(warning).not.toContain("identity_core");
  });

  test("a reserved scope keeps room for its block even when a high-trust block would fill the budget", () => {
    const results = [
      makeResult({ id: "a", scopesMatched: ["values"], trust: "high", weight: 1, content: big(260) }),
      makeResult({ id: "b", scopesMatched: ["current_state"], trust: "medium", weight: 0.5, content: big(80) }),
    ];
    const without = new DefaultPromptAssembler().assemble(view(results), { maxTokens: 300 });
    expect(without.blocks.map((b) => b.scope)).toEqual(["values"]); // current_state starved: 260 + 80 > 300

    const withReserve = new DefaultPromptAssembler().assemble(view(results), { maxTokens: 300, reserveScopes: ["current_state"] });
    expect(withReserve.blocks.map((b) => b.scope)).toContain("current_state");
    expect(withReserve.totalTokens).toBeLessThanOrEqual(300);
  });

  test("without reserveScopes the result is unchanged for a view that fits", () => {
    const results = [makeResult({ id: "a", scopesMatched: ["identity_core"], content: "short" })];
    const ctx = new DefaultPromptAssembler().assemble(view(results), { maxTokens: 300, reserveScopes: ["current_state"] });
    expect(ctx.blocks.map((b) => b.scope)).toEqual(["identity_core"]);
    expect(ctx.truncated).toBe(false);
  });

  test("a reservation that can never fit is released and does not starve blocks that fit", () => {
    const ctx = new DefaultPromptAssembler().assemble(
      view([
        makeResult({ id: "a", scopesMatched: ["identity_core"], trust: "high", weight: 1, content: big(80) }),
        makeResult({ id: "b", scopesMatched: ["values"], trust: "high", weight: 0.9, content: big(80) }),
        makeResult({ id: "c", scopesMatched: ["current_state"], trust: "medium", weight: 0.5, content: big(400) }),
      ]),
      { maxTokens: 300, reserveScopes: ["current_state"] },
    );
    expect(ctx.blocks.map((b) => b.scope)).toEqual(["identity_core", "values"]);
  });

  test("reserved scopes do not starve each other: the second keeps room even after a large sibling", () => {
    const ctx = new DefaultPromptAssembler().assemble(
      view([
        makeResult({ id: "a", scopesMatched: ["identity_core"], trust: "high", weight: 1, content: big(260) }),
        makeResult({ id: "b", scopesMatched: ["current_state"], trust: "medium", weight: 0.5, content: big(80) }),
      ]),
      { maxTokens: 300, reserveScopes: ["identity_core", "current_state"] },
    );
    expect(ctx.blocks.map((b) => b.scope)).toContain("current_state");
    expect(ctx.totalTokens).toBeLessThanOrEqual(300);
  });

  test("a large block of a reserved scope is skipped when a smaller block of the same scope lets a sibling fit", () => {
    const ctx = new DefaultPromptAssembler().assemble(
      view([
        makeResult({ id: "a", scopesMatched: ["current_state"], trust: "high", weight: 1, content: big(220) }),
        makeResult({ id: "b", scopesMatched: ["current_state"], trust: "medium", weight: 0.5, content: big(40) }),
        makeResult({ id: "c", scopesMatched: ["identity_core"], trust: "medium", weight: 0.4, content: big(150) }),
      ]),
      { maxTokens: 300, reserveScopes: ["current_state", "identity_core"] },
    );
    const scopes = ctx.blocks.map((b) => b.scope);
    expect(scopes).toContain("identity_core");
    expect(scopes).toContain("current_state");
    expect(ctx.totalTokens).toBeLessThanOrEqual(300);
  });

  test("the result exposes the dropped scopes and block count without block contents", () => {
    const ctx = new DefaultPromptAssembler().assemble(
      view([
        makeResult({ id: "a", scopesMatched: ["identity_core"], trust: "high", weight: 1, content: big(100) }),
        makeResult({ id: "b", scopesMatched: ["values"], trust: "high", weight: 0.9, content: big(900) }),
      ]),
      { maxTokens: 300 },
    );
    expect(ctx.droppedScopes).toEqual(["values"]);
    expect(ctx.droppedBlocks).toBe(1);
  });
});

describe("reservationIndex", () => {
  test("finding the reserved candidates reads each block a bounded number of times", () => {
    const count = 2000;
    const reserved = new Set(["identity_core", "current_state"]);
    let reads = 0;
    const blocks = Array.from({ length: count }, (_, i) => ({
      get scope() {
        reads++;
        return i === count - 1 ? "current_state" : "identity_core";
      },
    }));
    const costs = blocks.map(() => 10);

    const cheapestAfter = reservationIndex(blocks, costs, reserved, 2000);
    for (let i = 0; i < count; i++) cheapestAfter("current_state", i);

    expect(reads).toBeLessThanOrEqual(count * reserved.size * 2);
  });

  test("returns the same cheapest fitting cost as a direct scan", () => {
    const scopes = ["identity_core", "current_state", "relationship"];
    const reserved = new Set(["identity_core", "current_state"]);
    let seed = 7;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let round = 0; round < 200; round++) {
      const length = next(12);
      const blocks = Array.from({ length }, () => ({ scope: scopes[next(scopes.length)]! }));
      const costs = blocks.map(() => 1 + next(120));
      const budget = 1 + next(100);
      const cheapestAfter = reservationIndex(blocks, costs, reserved, budget);
      for (let i = 0; i < length; i++) {
        for (const scope of reserved) {
          const fitting = costs.filter((cost, j) => j > i && blocks[j]!.scope === scope && cost <= budget);
          expect(cheapestAfter(scope, i)).toBe(fitting.length ? Math.min(...fitting) : Infinity);
        }
      }
    }
  });
});
