import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RoomConfig } from "../src/config/types";

// Real factory execution lives in a fresh process: importing its defaults must
// never bind this test process to an operator HOME or a shared module mock.
interface ProbeResult {
  type: string;
  perAgentDbExists: boolean;
  dedicatedDbExists: boolean;
}

async function runProbe(config: RoomConfig, forceFailure = false): Promise<ProbeResult> {
  const home = mkdtempSync(join(tmpdir(), "store-registry-fixture-"));
  try {
    const child = Bun.spawnSync([
      process.execPath,
      join(import.meta.dir, "fixtures/store-registry-probe.ts"),
      home,
      forceFailure ? "fixture-fail" : JSON.stringify(config),
    ], {
      env: {
        PATH: process.env.PATH ?? "",
        TMPDIR: process.env.TMPDIR ?? tmpdir(),
        HOME: home,
        ANIMA_HOME: home,
        ANIMA_COST_DB: ":memory:",
        TZ: "UTC",
        NODE_ENV: "test",
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10000,
    });
    if (child.exitCode !== 0) {
      throw Error(`fixture child refused: ${new TextDecoder().decode(child.stderr)}`);
    }
    const result = JSON.parse(new TextDecoder().decode(child.stdout));
    expect(result.home).toBe(home);
    expect(result.parentSecretPresent).toBe(false);
    expect(result.healthRegistered).toBe(result.type !== "undefined");
    return {
      type: result.type,
      perAgentDbExists: result.perAgentDbExists,
      dedicatedDbExists: result.dedicatedDbExists,
    };
  } finally {
    rmSync(home, { recursive: true, force: true });
    expect(existsSync(home)).toBe(false);
  }
}

async function probeFactory(config: RoomConfig, forceFailure = false): Promise<string> {
  return (await runProbe(config, forceFailure)).type;
}

function makeConfig(
  name: string,
  crossSessionBootstrap = true,
): RoomConfig {
  return {
    identity: { name, label: name },
    provider: { type: "claude" },
    policy: { allowedRoots: ["/tmp"] },
    session: { defaultMode: "plan", autoModeOptIn: false, compactThreshold: 60000 },
    boot: { gene: "PREFACE.md", sessionContext: [] },
    memory: crossSessionBootstrap
      ? { crossSessionBootstrap: true }
      : undefined,
  };
}

/** The probe child resolves `__ROOT__` to its own temporary HOME. */
function makeDedicatedConfig(name: string): RoomConfig {
  const config = makeConfig(name);
  config.memory = {
    crossSessionBootstrap: true,
    dedicatedStore: { agent: name, dbPath: "__ROOT__/episodic/fixture-agent.db" },
  };
  return config;
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("createAgentMemoryStore", () => {
  test("routes a configured dedicated backend for that agent only", async () => {
    const result = await runProbe(makeDedicatedConfig("fixture-agent"));
    expect(result.type).toBe("DedicatedEpisodicStore");
    expect(result.dedicatedDbExists).toBe(true);
  });

  test("writes nothing to a per-agent memory.db when a dedicated backend is configured", async () => {
    const result = await runProbe(makeDedicatedConfig("fixture-agent"));
    expect(result.perAgentDbExists).toBe(false);
  });

  test("a standard colony agent still writes a per-agent memory.db", async () => {
    const result = await runProbe(makeConfig("cleo"));
    expect(result.type).toBe("AnimaEntityStore");
    expect(result.perAgentDbExists).toBe(true);
  });

  test("returns AnimaEntityStore for cleo agent", async () => {
    const store = await probeFactory(makeConfig("cleo"));
    expect(store).toBe("AnimaEntityStore");
  });

  test("returns GraphMemoryAdapter for bruno agent", async () => {
    const config = makeConfig("bruno");
    config.memory = { ...config.memory, backend: "bruno-entity" };
    const store = await probeFactory(config);
    expect(store).toBe("GraphMemoryAdapter");
  });

  test("returns AnimaEntityStore for standard colony agents", async () => {
    // hana is a standard agent — uses AnimaEntityStore
    const store = await probeFactory(makeConfig("hana"));
    expect(store).toBe("AnimaEntityStore");
  });

  test("returns AnimaEntityStore for lena", async () => {
    const store = await probeFactory(makeConfig("lena"));
    expect(store).toBe("AnimaEntityStore");
  });

  test("returns AnimaEntityStore for milo", async () => {
    const store = await probeFactory(makeConfig("milo"));
    expect(store).toBe("AnimaEntityStore");
  });

  test("returns AnimaEntityStore for nora", async () => {
    const store = await probeFactory(makeConfig("nora"));
    expect(store).toBe("AnimaEntityStore");
  });

  test("returns AnimaEntityStore for pia", async () => {
    const store = await probeFactory(makeConfig("pia"));
    expect(store).toBe("AnimaEntityStore");
  });

  test("returns undefined when crossSessionBootstrap is not set", async () => {
    const store = await probeFactory(makeConfig("hana", false));
    expect(store).toBe("undefined");
  });

  test("returns undefined when memory config is absent", async () => {
    const config = makeConfig("hana", false);
    config.memory = undefined;
    const store = await probeFactory(config);
    expect(store).toBe("undefined");
  });
});

test("a dedicated config that names a different agent is refused, not written", async () => {
  const config = makeDedicatedConfig("fixture-agent");
  // A config typo must never attribute one agent's memories to another owner.
  config.memory!.dedicatedStore!.agent = "someone-else";

  await expect(runProbe(config)).rejects.toThrow(/dedicated store for/);
});

test("regression: parent credentials are forbidden and failed children leave no fixture state", async () => {
  const key = "ANIMA_FIXTURE_PARENT_SECRET";
  const previous = process.env[key];
  process.env[key] = "synthetic-store-canary";
  try {
    expect(await probeFactory(makeConfig("hana"))).toBe("AnimaEntityStore");
    await expect(probeFactory(makeConfig("hana"), true)).rejects.toThrow("intentional fixture failure before import");
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});

test("fixture root mismatch is forbidden before memory imports", () => {
  const root = mkdtempSync(join(tmpdir(), "store-root-guard-"));
  try {
    const child = Bun.spawnSync([
      process.execPath,
      join(import.meta.dir, "fixtures/store-registry-probe.ts"),
      root,
      "invalid-json-would-fail-after-import-guard",
    ], {
      env: { PATH: process.env.PATH ?? "", HOME: root, ANIMA_HOME: join(root, "wrong") },
      stdout: "pipe", stderr: "pipe", timeout: 10000,
    });
    expect(child.exitCode).not.toBe(0);
    expect(new TextDecoder().decode(child.stderr)).toContain("fixture root guard refused before import");
    expect(existsSync(join(root, ".anima"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
