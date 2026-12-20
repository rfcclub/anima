import { test, expect, describe } from "bun:test";

describe("MemoryConfig — new fields parsing", () => {
  test("RED: loadRoomConfig parses crossSessionBootstrap when present", async () => {
    const { loadRoomConfig } = await import("../../src/config/types");
    const yaml = `
identity:
  name: test-agent
  label: Test Agent
provider:
  type: openai
policy:
  allowedRoots: ["/tmp"]
session:
  defaultMode: plan
boot:
  gene: /tmp/gene.md
  sessionContext:
    - path: /tmp/context.md
memory:
  crossSessionBootstrap: true
  recallScope: pin
`;
    const config = loadRoomConfig(yaml);
    expect(config.memory?.crossSessionBootstrap).toBe(true);
    expect(config.memory?.recallScope).toBe("pin");
  });

  test("RED: no memory config means memory is undefined", async () => {
    const { loadRoomConfig } = await import("../../src/config/types");
    const yaml = `
identity:
  name: default-agent
  label: Default Agent
provider:
  type: openai
policy:
  allowedRoots: ["/tmp"]
session:
  defaultMode: plan
boot:
  gene: /tmp/gene.md
  sessionContext:
    - path: /tmp/context.md
`;
    const config = loadRoomConfig(yaml);
    expect(config.memory).toBeUndefined();
  });

  test("RED: memory config with only recallScope still parses", async () => {
    const { loadRoomConfig } = await import("../../src/config/types");
    const yaml = `
identity:
  name: recall-agent
  label: Recall Agent
provider:
  type: openai
policy:
  allowedRoots: ["/tmp"]
session:
  defaultMode: plan
boot:
  gene: /tmp/gene.md
  sessionContext:
    - path: /tmp/context.md
memory:
  recallScope: none
`;
    const config = loadRoomConfig(yaml);
    expect(config.memory?.recallScope).toBe("none");
    expect(config.memory?.crossSessionBootstrap).toBeUndefined();
  });
});

describe("ToolPolicy enforce flag (enforce-tool-policy SC-10/11)", () => {
  const base = (extra: string) => `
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

  test("SC-10: enforce defaults to warn", async () => {
    const { loadRoomConfig } = await import("../../src/config/types");
    expect(loadRoomConfig(base("")).policy.enforce).toBe("warn");
  });

  test("SC-10: explicit values parse", async () => {
    const { loadRoomConfig } = await import("../../src/config/types");
    for (const v of ["off", "warn", "block"]) {
      expect(loadRoomConfig(base(`  enforce: ${v}`)).policy.enforce).toBe(v as "off" | "warn" | "block");
    }
  });

  test("SC-11: unknown value is rejected", async () => {
    const { loadRoomConfig } = await import("../../src/config/types");
    expect(() => loadRoomConfig(base("  enforce: strict"))).toThrow();
  });
});

describe("MemoryConfig — hindsight pilot fields", () => {
  test("RED: loadRoomConfig parses hindsightBank and hindsightTimeoutMs", async () => {
    const { loadRoomConfig } = await import("../../src/config/types");
    const yaml = `
identity:
  name: pilot-agent
  label: Pilot Agent
provider:
  type: openai
policy:
  allowedRoots: ["/tmp"]
session:
  defaultMode: plan
boot:
  gene: /tmp/gene.md
  sessionContext:
    - path: /tmp/context.md
memory:
  type: shared
  hindsightBank: anima-cleo-pilot
  hindsightTimeoutMs: 7000
  hindsightTopK: 3
`;
    const config = loadRoomConfig(yaml);
    expect(config.memory?.hindsightBank).toBe("anima-cleo-pilot");
    expect(config.memory?.hindsightTimeoutMs).toBe(7000);
    expect(config.memory?.hindsightTopK).toBe(3);
    // Recall alone is not outbound consent: hindsightRetain defaults to absent (no write).
    expect(config.memory?.hindsightRetain).toBeUndefined();
  });

  test("hindsightRetain is parsed as its own opt-in, separate from the recall bank", async () => {
    const { loadRoomConfig } = await import("../../src/config/types");
    const yaml = `
identity:
  name: pilot-agent
  label: Pilot Agent
provider:
  type: openai
policy:
  allowedRoots: ["/tmp"]
session:
  defaultMode: plan
boot:
  gene: /tmp/gene.md
  sessionContext:
    - path: /tmp/context.md
memory:
  type: shared
  hindsightBank: anima-pilot-agent
  hindsightRetain: true
`;
    expect(loadRoomConfig(yaml).memory?.hindsightRetain).toBe(true);
  });
});

describe("SessionConfig substrateViewMaxTokens", () => {
  const base = (sessionExtra: string) => `
identity:
  name: test-agent
  label: Test Agent
provider:
  type: openai
policy:
  allowedRoots: ["/tmp"]
session:
  defaultMode: plan
${sessionExtra}
boot:
  gene: /tmp/gene.md
  sessionContext:
    - path: /tmp/context.md
`;

  test("is parsed when present and undefined when absent", async () => {
    const { loadRoomConfig } = await import("../../src/config/types");
    expect(loadRoomConfig(base("  substrateViewMaxTokens: 4500")).session.substrateViewMaxTokens).toBe(4500);
    expect(loadRoomConfig(base("")).session.substrateViewMaxTokens).toBeUndefined();
  });
});

describe("SessionConfig contextWindow and explicit compactThreshold", () => {
  const base = (sessionExtra: string) => `
identity:
  name: test-agent
  label: Test Agent
provider:
  type: openai
policy:
  allowedRoots: ["/tmp"]
session:
  defaultMode: plan
${sessionExtra}
boot:
  gene: /tmp/gene.md
  sessionContext:
    - path: /tmp/context.md
`;

  test("contextWindow is parsed when present and undefined when absent", async () => {
    const { loadRoomConfig } = await import("../../src/config/types");
    expect(loadRoomConfig(base("  contextWindow: 1050000")).session.contextWindow).toBe(1_050_000);
    expect(loadRoomConfig(base("")).session.contextWindow).toBeUndefined();
  });

  test("maxTokens stays the response cap and is never read as the window", async () => {
    const { loadRoomConfig } = await import("../../src/config/types");
    const config = loadRoomConfig(base("  maxTokens: 16000"));
    expect(config.session.maxTokens).toBe(16_000);
    expect(config.session.contextWindow).toBeUndefined();
  });

  test("compactThresholdExplicit is true only when config.yaml names the key", async () => {
    const { loadRoomConfig } = await import("../../src/config/types");
    const absent = loadRoomConfig(base(""));
    expect(absent.session.compactThreshold).toBe(60_000);
    expect(absent.session.compactThresholdExplicit).toBeUndefined();

    // An explicit 60,000 is honoured as an override, not mistaken for the loader's default.
    const explicitDefault = loadRoomConfig(base("  compactThreshold: 60000"));
    expect(explicitDefault.session.compactThreshold).toBe(60_000);
    expect(explicitDefault.session.compactThresholdExplicit).toBe(true);

    expect(loadRoomConfig(base("  compactThreshold: 30000")).session.compactThresholdExplicit).toBe(true);
    // A non-positive value is never honoured by the talk trigger, so it is not reported as an override.
    expect(loadRoomConfig(base("  compactThreshold: 0")).session.compactThresholdExplicit).toBeUndefined();
  });
});

describe("CartridgesConfig — the cartridges block", () => {
  const baseYaml = (extra: string) => `
identity:
  name: cartridge-agent
  label: Cartridge Agent
provider:
  type: openai
policy:
  allowedRoots: ["/tmp"]
session:
  defaultMode: edit
boot:
  gene: /tmp/gene.md
  sessionContext:
    - path: /tmp/context.md
${extra}
`;

  test("keeps the cartridges block from YAML", async () => {
    const { loadRoomConfig } = await import("../../src/config/types");
    const config = loadRoomConfig(baseYaml(`cartridges:
  universal: [engineering-common-lite]
  defaults: [warmth]
  defaultRole: programming
  selfSelect: craft
  budgetTokens: 9000
  taskPatterns:
    craft: [fix, implement]
`));

    expect(config.cartridges).toEqual({
      universal: ["engineering-common-lite"],
      defaults: ["warmth"],
      defaultRole: "programming",
      selfSelect: "craft",
      budgetTokens: 9000,
      taskPatterns: { craft: ["fix", "implement"] },
    });
  });

  test("no block leaves cartridges undefined", async () => {
    const { loadRoomConfig } = await import("../../src/config/types");
    expect(loadRoomConfig(baseYaml("")).cartridges).toBeUndefined();
  });

  test("null selfSelect is read as absent", async () => {
    const { loadRoomConfig } = await import("../../src/config/types");
    const config = loadRoomConfig(baseYaml("cartridges:\n  selfSelect: null\n"));
    expect(config.cartridges?.selfSelect).toBeUndefined();
  });

  test("invalid value type names the field", async () => {
    const { loadRoomConfig } = await import("../../src/config/types");
    expect(() => loadRoomConfig(baseYaml("cartridges:\n  universal: engineering\n"))).toThrow("cartridges.universal");
    expect(() => loadRoomConfig(baseYaml("cartridges:\n  budgetTokens: lots\n"))).toThrow("cartridges.budgetTokens");
    expect(() => loadRoomConfig(baseYaml("cartridges:\n  defaultRole: [programming]\n"))).toThrow("cartridges.defaultRole");
    expect(() => loadRoomConfig(baseYaml("cartridges: [programming]\n"))).toThrow("cartridges");
  });
});

describe("deniedPatterns are validated at load time", () => {
  const base = (patterns: string) => `
identity:
  name: pattern-agent
  label: Pattern Agent
provider:
  type: openai
policy:
  allowedRoots: ["/tmp"]
  deniedPatterns:
${patterns}
session:
  defaultMode: plan
boot:
  gene: /tmp/gene.md
  sessionContext:
    - path: /tmp/context.md
`;

  test("an invalid regex is refused instead of degrading to a substring match", async () => {
    const { loadRoomConfig, ConfigValidationError } = await import("../../src/config/types");
    expect(() => loadRoomConfig(base('    - "(unclosed"'))).toThrow(ConfigValidationError);
    expect(() => loadRoomConfig(base('    - "(unclosed"'))).toThrow("policy.deniedPatterns");
  });

  test("valid regexes load unchanged", async () => {
    const { loadRoomConfig } = await import("../../src/config/types");
    expect(loadRoomConfig(base('    - "rm\\\\s+-rf"\n    - "\\\\.ssh"')).policy.deniedPatterns).toEqual(["rm\\s+-rf", "\\.ssh"]);
  });

  test("an absent block stays undefined", async () => {
    const { loadRoomConfig } = await import("../../src/config/types");
    const yaml = `
identity:
  name: pattern-agent
  label: Pattern Agent
provider:
  type: openai
policy:
  allowedRoots: ["/tmp"]
session:
  defaultMode: plan
boot:
  gene: /tmp/gene.md
  sessionContext:
    - path: /tmp/context.md
`;
    expect(loadRoomConfig(yaml).policy.deniedPatterns).toBeUndefined();
  });
});
