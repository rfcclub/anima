import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ConfigValidationError, loadRoomConfig } from "../src/config/types";

const validConfig = `
identity:
  name: cleo
  label: Bodega Owner
provider:
  type: claude
  model: claude-3-5-sonnet-20241022
policy:
  allowedRoots: ["/home/user/work/anima/rooms/cleo/staging"]
  readOnlyRoots: ["/home/user/work/anima/rooms/cleo/mount"]
session:
  defaultMode: edit
  maxTokens: 4096
boot:
  gene: SOUL.md
  soul: SOUL.md
  sessionContext:
    - AGENTS.md
  additional: ["banter.md"]
`;

test("loadRoomConfig should parse valid YAML", () => {
  const config = loadRoomConfig(validConfig);
  expect(config.identity.name).toBe("cleo");
  expect(config.provider.type).toBe("claude");
  expect(config.policy.allowedRoots).toContain("/home/user/work/anima/rooms/cleo/staging");
  expect(config.session.defaultMode).toBe("edit");
  expect(config.session.autoModeOptIn).toBe(false);
  expect(config.session.compactThreshold).toBe(60000);
  expect(config.boot.gene).toBe("SOUL.md");
  expect(config.boot.sessionContext).toEqual([{ path: "AGENTS.md" }]);
  expect(config.boot.additional).toContain("banter.md");
});

test("loadRoomConfig should parse custom compact threshold", () => {
  const config = loadRoomConfig(validConfig.replace("maxTokens: 4096", "maxTokens: 4096\n  compactThreshold: 30000"));

  expect(config.session.compactThreshold).toBe(30000);
});

test("loadRoomConfig should parse the talk rotation limits", () => {
  const config = loadRoomConfig(validConfig.replace("maxTokens: 4096", "maxTokens: 4096\n  talkRotateAgeMs: 3600000\n  talkRotateTurns: 40"));

  expect(config.session.talkRotateAgeMs).toBe(3600000);
  expect(config.session.talkRotateTurns).toBe(40);
});

test("loadRoomConfig leaves the talk rotation limits unset so defaults apply", () => {
  const config = loadRoomConfig(validConfig);

  expect(config.session.talkRotateAgeMs).toBeUndefined();
  expect(config.session.talkRotateTurns).toBeUndefined();
});

test("loadRoomConfig should parse MCP servers", () => {
  const config = loadRoomConfig(`${validConfig}
mcp:
  servers:
    - name: filesystem
      command: bun
      args: ["mock-mcp.ts", "/tmp/work"]
      env:
        MCP_MODE: test
`);

  expect(config.mcp?.servers).toEqual([
    {
      name: "filesystem",
      command: "bun",
      args: ["mock-mcp.ts", "/tmp/work"],
      env: { MCP_MODE: "test" },
    },
  ]);
});

test("loadRoomConfig should throw ConfigValidationError for missing required fields", () => {
  const yamlText = `
identity:
  name: cleo
  label: Bodega Owner
provider:
  type: claude
  model: claude-3-5-sonnet-20241022
policy:
  allowedRoots: ["/home/user/work/anima/rooms/cleo/staging"]
  readOnlyRoots: ["/home/user/work/anima/rooms/cleo/mount"]
session:
  defaultMode: edit
  maxTokens: 4096
boot:
  additional: ["banter.md"]
`;

  expect(() => loadRoomConfig(yamlText)).toThrow(ConfigValidationError);
  expect(() => loadRoomConfig(yamlText)).toThrow("boot.gene");
});

test("loadRoomConfig should require allowedTools when auto mode is enabled", () => {
  const yamlText = validConfig.replace("defaultMode: edit", "defaultMode: auto\n  autoModeOptIn: true");

  expect(() => loadRoomConfig(yamlText)).toThrow(ConfigValidationError);
  expect(() => loadRoomConfig(yamlText)).toThrow("allowedTools required when autoModeOptIn is true");
});

// ── ContextManagementConfig ──────────────────────────────────────────────

test("contextManagement defaults to undefined when absent", () => {
  const config = loadRoomConfig(validConfig);
  expect(config.contextManagement).toBeUndefined();
});

test("contextManagement parses branching mode with defaults", () => {
  const config = loadRoomConfig(`${validConfig}
contextManagement:
  mode: branching
`);
  expect(config.contextManagement).toBeDefined();
  expect(config.contextManagement!.mode).toBe("branching");
  expect(config.contextManagement!.tokenBudget).toBe(40_000);
  expect(config.contextManagement!.protectedWindow).toBe(10);
  expect(config.contextManagement!.summarizeThreshold).toBe(1500);
  expect(config.contextManagement!.stubThreshold).toBe(300);
  expect(config.contextManagement!.ftsHotK).toBe(5);
});

test("contextManagement parses flat mode explicitly", () => {
  const config = loadRoomConfig(`${validConfig}
contextManagement:
  mode: flat
`);
  expect(config.contextManagement).toBeDefined();
  expect(config.contextManagement!.mode).toBe("flat");
});

test("contextManagement parses custom overrides", () => {
  const config = loadRoomConfig(`${validConfig}
contextManagement:
  mode: branching
  tokenBudget: 80000
  protectedWindow: 20
  summarizeThreshold: 2000
  stubThreshold: 500
  ftsHotK: 10
`);
  expect(config.contextManagement!.mode).toBe("branching");
  expect(config.contextManagement!.tokenBudget).toBe(80_000);
  expect(config.contextManagement!.protectedWindow).toBe(20);
  expect(config.contextManagement!.summarizeThreshold).toBe(2000);
  expect(config.contextManagement!.stubThreshold).toBe(500);
  expect(config.contextManagement!.ftsHotK).toBe(10);
});

test("contextManagement rejects invalid mode", () => {
  const yamlText = `${validConfig}
contextManagement:
  mode: invalid
`;
  expect(() => loadRoomConfig(yamlText)).toThrow(ConfigValidationError);
});

// ── memory.dedicatedStore ────────────────────────────────────────────────

test("memory.dedicatedStore is undefined when absent", () => {
  const config = loadRoomConfig(`${validConfig}
memory:
  crossSessionBootstrap: true
`);
  expect(config.memory?.dedicatedStore).toBeUndefined();
});

test("memory.dedicatedStore parses agent and dbPath", () => {
  const config = loadRoomConfig(`${validConfig}
memory:
  crossSessionBootstrap: true
  dedicatedStore:
    agent: fixture-agent
    dbPath: /var/lib/anima/episodic/fixture-agent.db
`);
  expect(config.memory?.dedicatedStore).toEqual({
    agent: "fixture-agent",
    dbPath: "/var/lib/anima/episodic/fixture-agent.db",
  });
});

test("memory.dedicatedStore rejects a block missing agent", () => {
  const yamlText = `${validConfig}
memory:
  dedicatedStore:
    dbPath: /var/lib/anima/episodic/fixture-agent.db
`;
  expect(() => loadRoomConfig(yamlText)).toThrow(ConfigValidationError);
  expect(() => loadRoomConfig(yamlText)).toThrow("memory.dedicatedStore.agent");
});

test("memory.dedicatedStore rejects a block missing dbPath", () => {
  const yamlText = `${validConfig}
memory:
  dedicatedStore:
    agent: fixture-agent
`;
  expect(() => loadRoomConfig(yamlText)).toThrow(ConfigValidationError);
  expect(() => loadRoomConfig(yamlText)).toThrow("memory.dedicatedStore.dbPath");
});

// ── dead idle-timeout config (#752) ──────────────────────────────────────

test("session.idleTimeoutMs is not a config key, because no idle timer exists", () => {
  const config = loadRoomConfig(validConfig);

  expect("idleTimeoutMs" in config.session).toBe(false);
});

test("session idle timeout is not presented as a feature in the docs", () => {
  const docs = [
    "README.md",
    "docs/ROOM_CONFIG.md",
    "docs/INTERFACES.md",
    "docs/DEVELOPER_GUIDE.md",
    "docs-site/agents/config.md",
  ];
  const mentions = docs.filter((path) =>
    readFileSync(resolve(import.meta.dir, "..", path), "utf8").includes("idleTimeoutMs"),
  );

  expect(mentions).toEqual([]);
});
