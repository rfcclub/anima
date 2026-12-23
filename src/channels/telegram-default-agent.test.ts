import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { TelegramGateway } from "./telegram-gateway";

const base = { botToken: "t", webhookSecret: "s" };
const ENV = "ANIMA_DEFAULT_AGENT";
const saved = Bun.env[ENV];

function pinned(gw: TelegramGateway): string | undefined {
  return (gw as unknown as { sessionOptions: { defaultAgent?: string } }).sessionOptions.defaultAgent;
}

afterEach(() => {
  if (saved === undefined) delete Bun.env[ENV];
  else Bun.env[ENV] = saved;
});

describe("telegram default agent follows configuration", () => {
  test("uses the option with an arbitrary name", () => {
    expect(pinned(new TelegramGateway({ ...base, defaultAgent: "zork" }))).toBe("zork");
  });

  test("uses the environment with an arbitrary name", () => {
    Bun.env[ENV] = "quux";
    expect(pinned(new TelegramGateway(base))).toBe("quux");
  });

  test("pins no agent when nothing is configured", () => {
    delete Bun.env[ENV];
    expect(pinned(new TelegramGateway(base))).toBeUndefined();
  });
});

describe("product source does not name roster agents", () => {
  const files = [
    "channels/telegram.ts", "channels/telegram-gateway.ts", "tools/a2a.ts", "tools/definitions.ts",
    "providers/interface.ts", "mesh-jobs/review-text.ts", "mesh-jobs/intent-quorum.ts",
    "mesh-a2a/agent-presence.ts", "mesh-a2a/agent-tools.ts", "web-chat/adapters.ts", "config/types.ts", "cli.ts",
  ];
  const colony = JSON.parse(readFileSync(new URL("../../data/colony.json", import.meta.url), "utf8"));
  const names = new Set<string>();
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if ((k === "agentId" || k === "owner" || k === "lead") && typeof x === "string") names.add(x.toLowerCase());
        walk(x);
      }
    }
  };
  walk(colony);
  names.delete("owner");

  test("roster names are found in the colony file", () => {
    expect(names.size).toBeGreaterThan(5);
  });

  for (const f of files) {
    test(f, () => {
      const text = readFileSync(new URL(`../${f}`, import.meta.url), "utf8").toLowerCase();
      const hits = [...names].filter((n) => new RegExp(`(^|[^a-z0-9])${n}([^a-z0-9]|$)`).test(text));
      expect(hits).toEqual([]);
    });
  }
});
