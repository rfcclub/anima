/**
 * rfcclub/anima#746: a room config that names no dedicated store must not disable the deep-dream beam fallback.
 *
 * `readDedicatedStoreRouting` reads `<room>/config.yaml`. An empty file (or one holding only comments) makes
 * `yaml.load` return null, and a bare `memory:` key makes the block null. Both used to be classified `invalid`, so
 * `readAgentBeams` returned `[]` and the agent silently lost its fallback even though it declared no dedicated store.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

  test("a config that is gone by the second read fails closed instead of taking the legacy branch", async () => {
    // The town UI rewrites this file in place, so a document read as empty can be a half-written one rather than a
    // room that declares nothing. Taking the legacy branch there could read a retired memory.db still on disk
    // (review on #746). `stableRead` asks again; a disagreement means the document moved under us, so it is refused.
    //
    // The second read is made to disagree by removing the file: an ESM module cannot be spied on, and a deletion is
    // the same signal — the config the first read saw is not the config on disk any more.
    const configPath = join(room, "config.yaml");
    writeFileSync(configPath, "");
    const warnLines: string[] = [];
    const original = console.warn;
    console.warn = (...a: unknown[]) => { warnLines.push(a.map(String).join(" ")); };
    let pending: Promise<unknown>;
    try {
      pending = new DeepDream().readAgentBeams(room, ["2026-12-04"]);
      // Drop the file while the (async) read is still in flight, before the stability re-read happens.
      rmSync(configPath, { force: true });
      await pending;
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
