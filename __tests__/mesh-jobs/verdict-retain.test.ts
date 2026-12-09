import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewVerdictRetainer } from "../../src/mesh-jobs/verdict-retain";

describe("reviewVerdictRetainer (#664)", () => {
  const cfg = (memory: string) => `
identity:
  name: jade
  label: Jade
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
${memory}`;

  function rooms(memory: string): string {
    const dir = mkdtempSync(join(tmpdir(), "mesh-rooms-"));
    mkdirSync(join(dir, "jade"), { recursive: true });
    writeFileSync(join(dir, "jade", "config.yaml"), cfg(memory), "utf-8");
    return dir;
  }

  function configFile(): string {
    const path = join(mkdtempSync(join(tmpdir(), "mesh-hs-")), "coding-agent.json");
    writeFileSync(path, JSON.stringify({ apiUrl: "http://hs.test:8891", apiToken: "tok-SECRET" }), "utf-8");
    return path;
  }

  test("a room that opted in retains the verdict to her own bank and to the colony bank", async () => {
    const urls: string[] = [];
    const fetchFn = (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ success: true, items_count: 1, async: false }), { status: 200 });
    }) as unknown as typeof fetch;

    const retain = reviewVerdictRetainer(rooms("  hindsightBank: anima-jade-pilot\n"), { configPath: configFile(), fetchFn });
    await retain({ agent: "jade", repo: "rfcclub/anima", pr: 700, verdict: "APPROVE", conclusion: "One concrete change." });

    expect(urls).toEqual([
      "http://hs.test:8891/v1/default/banks/anima-jade-pilot/memories",
      "http://hs.test:8891/v1/default/banks/anima-colony/memories",
    ]);
  });

  test("a room without memory.hindsightBank makes no network call", async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      return new Response(JSON.stringify({ success: true, items_count: 1 }), { status: 200 });
    }) as unknown as typeof fetch;

    const retain = reviewVerdictRetainer(rooms(""), { configPath: configFile(), fetchFn });
    await retain({ agent: "jade", repo: "rfcclub/anima", pr: 700, verdict: "APPROVE", conclusion: "One concrete change." });

    expect(calls).toBe(0);
  });

  test("an agent with no room config is not retained anywhere", async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      return new Response(JSON.stringify({ success: true, items_count: 1 }), { status: 200 });
    }) as unknown as typeof fetch;

    const retain = reviewVerdictRetainer(mkdtempSync(join(tmpdir(), "mesh-rooms-empty-")), { configPath: configFile(), fetchFn });
    await retain({ agent: "jade", repo: "rfcclub/anima", pr: 700, verdict: "APPROVE", conclusion: "One concrete change." });

    expect(calls).toBe(0);
  });
});
