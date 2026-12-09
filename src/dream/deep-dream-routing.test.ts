/**
 * rfcclub/anima#746: a room config that names no dedicated store must not disable the deep-dream beam fallback.
 *
 * `readDedicatedStoreRouting` reads `<room>/config.yaml`. An empty file (or one holding only comments) makes
 * `yaml.load` return null, and a bare `memory:` key makes the block null. Both used to be classified `invalid`, so
 * `readAgentBeams` returned `[]` and the agent silently lost its fallback even though it declared no dedicated store.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeepDream } from "./deep-dream";

let root: string;
let room: string;
const originalHome = process.env.ANIMA_HOME;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "deep-dream-routing-"));
  room = join(root, "lena");
  mkdirSync(room, { recursive: true });
  // The legacy fallback reads `<ANIMA_HOME>/agents/<agent>/memory.db`; point it at this fixture so nothing touches
  // the real home.
  process.env.ANIMA_HOME = root;
});

afterEach(() => {
  if (originalHome === undefined) delete process.env.ANIMA_HOME;
  else process.env.ANIMA_HOME = originalHome;
  rmSync(root, { recursive: true, force: true });
});

/** Runs the read with console.warn captured, and returns the lines the code logged. */
async function readWithWarnings(room: string): Promise<{ lines: string[] }> {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try {
    await new DeepDream().readAgentBeams(room, ["2026-12-04"]);
  } finally {
    console.warn = original;
  }
  return { lines };
}

describe("deep-dream store routing (#746)", () => {
  test("an empty config.yaml is 'no dedicated store', not an unreadable routing", async () => {
    writeFileSync(join(room, "config.yaml"), "");

    const { lines } = await readWithWarnings(room);

    expect(lines.join("\n")).not.toContain("unreadable dedicated store routing");
  });

  test("a comment-only config.yaml is 'no dedicated store' too", async () => {
    writeFileSync(join(room, "config.yaml"), "# this room declares no backend\n\n");

    const { lines } = await readWithWarnings(room);

    expect(lines.join("\n")).not.toContain("unreadable dedicated store routing");
  });

  test("a bare `memory:` key is 'no dedicated store', not a non-object block", async () => {
    writeFileSync(join(room, "config.yaml"), "memory:\n");

    const { lines } = await readWithWarnings(room);

    expect(lines.join("\n")).not.toContain("unreadable dedicated store routing");
  });

  test("a config whose mtime moved between the two reads fails closed", async () => {
    // Deterministic, no race: the class takes the stability probe as a seam, so the "after" state is exactly what
    // this test says it is. The file on disk is static and empty; only the probe reports a changed mtime.
    writeFileSync(join(room, "config.yaml"), "");
    const moving = new DeepDream(undefined, async () => ({ text: "", mtimeMs: Date.now() + 60_000 }));

    const warnLines: string[] = [];
    const original = console.warn;
    console.warn = (...a: unknown[]) => { warnLines.push(a.map(String).join(" ")); };
    try {
      await moving.readAgentBeams(room, ["2026-12-04"]);
    } finally {
      console.warn = original;
    }

    expect(warnLines.join("\n")).toContain("unreadable dedicated store routing");
  });

  test("a config whose second read reports a different text fails closed too", async () => {
    // The mtime must MATCH the first read, or this test would pass on the mtime branch and never exercise the text
    // branch it claims (review on #761, lumina). The file's timestamp is pinned first and handed to the probe.
    const configPath = join(room, "config.yaml");
    writeFileSync(configPath, "");
    const pinned = new Date(Date.now() - 60_000);
    utimesSync(configPath, pinned, pinned);
    const pinnedMs = statSync(configPath).mtimeMs;
    const rewritten = new DeepDream(undefined, async () => ({ text: "memory:\n  dedicatedStore: {}\n", mtimeMs: pinnedMs }));

    const warnLines: string[] = [];
    const original = console.warn;
    console.warn = (...a: unknown[]) => { warnLines.push(a.map(String).join(" ")); };
    try {
      await rewritten.readAgentBeams(room, ["2026-12-04"]);
    } finally {
      console.warn = original;
    }

    expect(warnLines.join("\n")).toContain("unreadable dedicated store routing");
  });

  test.each([
    ["a YAML sequence at the top level", "[]\n", /not a YAML mapping/],
    ["a memory block that is a sequence", "memory: []\n", /non-object memory block/],
    ["a memory block that is a scalar", "memory: x\n", /non-object memory block/],
  ])("wrong-shaped config (%s) is invalid, not none", async (_label, content, reason) => {
    writeFileSync(join(room, "config.yaml"), content as string);

    const { lines } = await (async () => {
      const collected: string[] = [];
      const original = console.warn;
      console.warn = (...a: unknown[]) => { collected.push(a.map(String).join(" ")); };
      try {
        await new DeepDream().readAgentBeams(room, ["2026-12-04"]);
      } finally { console.warn = original; }
      return { lines: collected };
    })();

    // The stability check accepts a static wrong-shaped file, so the refusal must be the shape, not a mid-write.
    expect(lines.join("\n")).toMatch(reason as RegExp);
  });

  test("a config that really declares a broken dedicated store is still refused", async () => {
    // The guard this issue must not weaken: a routing that names a store but cannot be trusted still warns and
    // returns nothing, so a retired store is not resurrected.
    writeFileSync(join(room, "config.yaml"), "memory:\n  dedicatedStore:\n    agent: someone-else\n    dbPath: /tmp/x.db\n");

    const { lines } = await readWithWarnings(room);

    expect(lines.join("\n")).toContain("unreadable dedicated store routing");
  });
});
