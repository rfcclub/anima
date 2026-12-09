import { describe, expect, test } from "bun:test";
import { buildSystemPrompt } from "../../src/agents/prompter";
import type { LoadedAgent } from "../../src/agents/loader";
import type { RoomConfig } from "../../src/config/types";
import { NullMemoryAdapter } from "../../src/memory/null-adapter";

function agent(): LoadedAgent {
  return {
    name: "bruno",
    label: "Bruno",
    roomDir: "/fixture/bruno",
    config: {
      identity: { name: "bruno", label: "Bruno" },
      provider: { type: "test", model: "test" },
      policy: { allowedRoots: [] },
      session: { defaultMode: "auto", autoModeOptIn: false, compactThreshold: 2_000 },
      boot: { gene: "AGENTS.md", sessionContext: [] },
    } as RoomConfig,
    geneContent: "Keep changes small.",
    soulContent: "## Soul\n\nBruno.",
    sessionContextFiles: [],
    additionalContent: [],
    memoryAdapter: new NullMemoryAdapter(),
  };
}


describe("shared-knowledge catalog in the prompt", () => {
  test("the catalog reaches every agent's prompt, after the cache boundary", () => {
    const catalog = [
      "## Shared Knowledge",
      "The colony's shared directory is indexed locally.",
      "- notes: 2 documents, newest 2026-02-01",
    ].join("\n");
    const withCatalog = buildSystemPrompt(agent(), { sharedKnowledgeCatalog: catalog });
    expect(withCatalog.full).toContain("## Shared Knowledge");
    expect(withCatalog.dynamicSuffix).toContain("## Shared Knowledge");
    // Cache stability: the catalog is volatile, so it never enters the static prefix.
    expect(withCatalog.staticPrefix).not.toContain("## Shared Knowledge");
    const without = buildSystemPrompt(agent(), {});
    expect(withCatalog.staticHash).toBe(without.staticHash);
    expect(without.full).not.toContain("## Shared Knowledge");
  });

  test("an empty catalog adds no section at all", () => {
    const prompt = buildSystemPrompt(agent(), { sharedKnowledgeCatalog: "   " });
    expect(prompt.full).not.toContain("## Shared Knowledge");
    expect(prompt.dynamicSuffix).not.toContain("Shared Knowledge");
  });
});
