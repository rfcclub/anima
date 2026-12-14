import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentLoader } from "../../src/agents/loader";

describe("configuration-only agent loading", () => {
  test("reads identity and review policy without boot files, actions or memory initialization", async () => {
    const root = mkdtempSync(join(tmpdir(), "headless-loader-"));
    const room = join(root, "finn");
    const action = join(root, "action-ran");
    mkdirSync(room);
    writeFileSync(join(room, "config.yaml"), JSON.stringify({
      identity: { name: "Finn", label: "Iron Will", identityAnchor: "PRIVATE_ANCHOR" },
      provider: { type: "fixture", model: "fixture-model" },
      policy: { allowedRoots: [room], allowedTools: ["anima_github"] },
      session: { defaultMode: "auto", autoModeOptIn: true },
      boot: { gene: "missing-AGENTS.md", soul: "missing-SOUL.md", sessionContext: [{ path: "missing-trajectory.md" }], extraActions: [{ label: "action", run: `touch ${action}` }] },
      memory: { type: "custom", crossSessionBootstrap: true, entityScript: "missing-memory" },
    }));
    const loader = new AgentLoader({ roomsDir: root });
    const config = await loader.loadConfig("finn");
    expect(config.identity).toMatchObject({ name: "Finn", label: "Iron Will" });
    expect(config.policy.allowedTools).toEqual(["anima_github"]);
    expect(existsSync(action)).toBe(false);
    expect(await loader.loadIdentity("finn")).toEqual({ name: "Finn", label: "Iron Will" });
  });
});

describe("substrate lookup for a work session (rfcclub/anima#420)", () => {
  test("an aliased room finds the canonical agent's map; a missing map is reported, not guessed", async () => {
    const root = mkdtempSync(join(tmpdir(), "loader-substrate-"));
    const rooms = join(root, "rooms");
    const sources = join(root, "sources");
    // The room directory is the alias; its config names the canonical agent that owns the substrate source.
    const room = join(rooms, "nightshift");
    const source = join(sources, "finn");
    mkdirSync(room, { recursive: true });
    mkdirSync(source, { recursive: true });
    writeFileSync(join(room, "config.yaml"), [
      "identity: { name: finn, label: Night Shift }",
      "provider: { type: fixture, model: fixture-model }",
      "policy: { allowedRoots: [] }",
      "session: { defaultMode: auto, autoModeOptIn: false }",
      "boot: { gene: GENE.md, sessionContext: [ctx.md] }",
    ].join("\n"));
    writeFileSync(join(source, "substrate.map.yaml"), JSON.stringify({
      version: 1, agent_id: "finn", substrate_type: "test", root: source,
      scopes: { identity_core: { description: "Identity", required: true, sources: [{ type: "paths", paths: ["soul.md"], trust: "high", weight: 1 }] } },
    }));
    writeFileSync(join(source, "soul.md"), "# Identity\nCanonical author.");
    const loader = new AgentLoader({ roomsDir: rooms, agentSourceDir: sources, substrateDir: join(root, "none"), log() {} });

    const aliased = await loader.substrate("nightshift");
    expect(aliased.substrateAdapter).toBeDefined();
    expect(aliased.substrateViewLayer).toBeDefined();
    expect(aliased.substrateError).toBeUndefined();

    // No map at all is an empty answer, never a failure.
    expect(await loader.substrate("nobody")).toEqual({});
  });

  test("a map that exists but does not parse is a load failure, never reported as a missing map", async () => {
    const root = mkdtempSync(join(tmpdir(), "loader-substrate-broken-"));
    const room = join(root, "finn");
    mkdirSync(room, { recursive: true });
    writeFileSync(join(room, "substrate.map.yaml"), "scopes: [unclosed");
    const loader = new AgentLoader({ roomsDir: root, agentSourceDir: join(root, "none"), substrateDir: join(root, "none"), log() {} });

    const result = await loader.substrate("finn");
    expect(result.substrateAdapter).toBeUndefined();
    expect(result.substrateError).toBeInstanceOf(Error);
  });
});
