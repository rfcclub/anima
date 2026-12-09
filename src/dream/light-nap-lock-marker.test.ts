import { test, expect, beforeEach, afterEach, mock, describe } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";

/**
 * `fs.writeSync` takes a Buffer/Uint8Array. Bun accepts a string here, Node
 * does not (`ERR_INVALID_ARG_TYPE`), so a string marker throws on lock
 * acquisition and leaves a stamp-less lock file behind that no later writer
 * may reclaim.
 *
 * The mock reproduces Node's argument checking so the difference is observable
 * under `bun test`, which is otherwise lenient. Everything the test itself uses
 * is captured before `mock.module` runs: mocking replaces the module namespace,
 * so a late `realFs.writeSync` lookup would call the mock and recurse.
 */
const realFs = await import("node:fs");
const realWriteSync = realFs.writeSync;
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = realFs;

mock.module("node:fs", () => ({
  ...realFs,
  writeSync: (fd: number, data: unknown, ...rest: unknown[]) => {
    if (typeof data === "string") {
      const error = new TypeError(
        'The "data" argument must be of type string or an instance of Buffer, TypedArray, or DataView. Received type string',
      ) as TypeError & { code?: string };
      error.code = "ERR_INVALID_ARG_TYPE";
      throw error;
    }
    return (realWriteSync as (...args: unknown[]) => number)(fd, data, ...rest);
  },
}));

const { appendBeamEntries } = await import("./light-nap");

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "light-nap-marker-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function makeBeam() {
  return {
    timestamp: "2026-09-13T18:00:00.000Z",
    agent: "hana",
    session: "pulse:integrate",
    keywords: ["integrate"],
    source: "pulse-anima:integrate",
    content: "A beam written while another session may be closing.",
  };
}

describe("beam lock marker write", () => {
  test("stamps the lock file with bytes and releases it", async () => {
    await appendBeamEntries(dir, [makeBeam()]);

    const filePath = join(dir, "staging", "beams", "2026-09-13.md");
    expect(existsSync(filePath)).toBe(true);
    // Released, not left behind: a stamp-less lock is unreclaimable.
    expect(existsSync(`${filePath}.lock`)).toBe(false);
    expect(readFileSync(filePath, "utf-8")).toContain("- Agent: hana");
  });

  test("an unstamped stale lock is never reclaimed, so the write times out", async () => {
    const beamsDir = join(dir, "staging", "beams");
    mkdirSync(beamsDir, { recursive: true });
    // What a failed marker write leaves behind today: no PID, no verification.
    writeFileSync(join(beamsDir, "2026-09-13.md.lock"), "");

    await expect(appendBeamEntries(dir, [makeBeam()])).rejects.toThrow(/locked/);
  }, 15_000);
});
