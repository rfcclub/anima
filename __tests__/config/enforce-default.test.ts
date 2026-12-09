import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  inheritsEnforceDefault,
  reportEnforceDefaultOnce,
  warnRoomsInheritingEnforceDefault,
} from "../../src/config/enforce-default";

const roomYaml = (extra: string) => `
identity:
  name: test-agent
  label: Test Agent
provider:
  type: openai
policy:
  allowedRoots: ["/tmp"]
${extra}
session:
  defaultMode: plan
boot:
  gene: /tmp/gene.md
  sessionContext:
    - path: /tmp/context.md
`;

describe("#751 policy.enforce default is inherited only with a name", () => {
  test("a policy block without enforce inherits the default", () => {
    expect(inheritsEnforceDefault(roomYaml(""))).toBe(true);
  });

  test("every declared mode is a choice, including warn", () => {
    for (const mode of ["off", "warn", "block"]) {
      expect(inheritsEnforceDefault(roomYaml(`  enforce: ${mode}`))).toBe(false);
    }
  });

  test("unparseable or shapeless configs are not reported", () => {
    expect(inheritsEnforceDefault("policy: [")).toBe(false);
    expect(inheritsEnforceDefault("[]")).toBe(false);
  });
});

describe("#751 startup names every room that inherits the default", () => {
  let roomsDir: string;

  beforeAll(() => {
    roomsDir = mkdtempSync(join(tmpdir(), "enforce-default-"));
    const room = (name: string, extra: string) => {
      mkdirSync(join(roomsDir, name));
      writeFileSync(join(roomsDir, name, "config.yaml"), roomYaml(extra));
    };
    room("declared-block", "  enforce: block");
    room("declared-warn", "  enforce: warn");
    room("inherits", "");
    mkdirSync(join(roomsDir, "_shared"));
    mkdirSync(join(roomsDir, "no-config"));
  });
  afterAll(() => rmSync(roomsDir, { recursive: true, force: true }));

  test("one warning line names the inheriting rooms and nothing else", async () => {
    const lines: unknown[] = [];
    const names = await warnRoomsInheritingEnforceDefault({
      roomsDir,
      log: (record) => lines.push(record),
    });
    expect(names).toEqual(["inherits"]);
    expect(lines).toEqual([{ event: "policy_enforce_default", mode: "warn", rooms: ["inherits"] }]);
  });

  test("a deployment where every room declares a mode logs nothing", async () => {
    const declared = mkdtempSync(join(tmpdir(), "enforce-declared-"));
    try {
      mkdirSync(join(declared, "a"));
      writeFileSync(join(declared, "a", "config.yaml"), roomYaml("  enforce: block"));
      const lines: unknown[] = [];
      expect(await warnRoomsInheritingEnforceDefault({ roomsDir: declared, log: (record) => lines.push(record) })).toEqual([]);
      expect(lines).toHaveLength(0);
    } finally {
      rmSync(declared, { recursive: true, force: true });
    }
  });

  test("a missing rooms directory is not a startup failure", async () => {
    const lines: unknown[] = [];
    expect(
      await warnRoomsInheritingEnforceDefault({ roomsDir: join(roomsDir, "absent"), log: (record) => lines.push(record) }),
    ).toEqual([]);
    expect(lines).toHaveLength(0);
  });
});

describe("#751 one startup record per process (#831 review: no duplicate warning)", () => {
  test("a room that inherits the default is named once even when startup runs twice", async () => {
    const rooms = mkdtempSync(join(tmpdir(), "enforce-once-"));
    try {
      mkdirSync(join(rooms, "inherits"));
      writeFileSync(join(rooms, "inherits", "config.yaml"), roomYaml(""));
      const lines: unknown[] = [];
      const log = (record: unknown) => lines.push(record);
      expect(await reportEnforceDefaultOnce({ roomsDir: rooms, log })).toEqual(["inherits"]);
      expect(await reportEnforceDefaultOnce({ roomsDir: rooms, log })).toEqual([]);
      expect(lines).toEqual([{ event: "policy_enforce_default", mode: "warn", rooms: ["inherits"] }]);
    } finally {
      rmSync(rooms, { recursive: true, force: true });
    }
  });

  test("startServer reaches the warning through that one guarded entry point", () => {
    const source = readFileSync(join(import.meta.dir, "../../src/server.ts"), "utf8");
    expect(source.match(/warnRoomsInheritingEnforceDefault\(/g) ?? []).toHaveLength(0);
    expect(source.match(/reportEnforceDefaultOnce\(/g) ?? []).toHaveLength(1);
  });
});
