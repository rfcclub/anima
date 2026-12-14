import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderErrorLog } from "../../src/work/provider-error-log";

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anima-provider-errors-"));
  path = join(dir, "logs", "provider-errors.log");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("provider error log", () => {
  test("writes one line per error", () => {
    const record = createProviderErrorLog(path, 1_000);
    record({ orderId: "ord_1", error: "429 too many requests" });
    record({ orderId: "ord_2", error: "upstream timeout" });

    const lines = readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(lines.map((line) => [line.orderId, line.error])).toEqual([["ord_1", "429 too many requests"], ["ord_2", "upstream timeout"]]);
    expect(typeof lines[0].ts).toBe("string");
  });

  test("never holds more than two files of the cap, and keeps the newest", () => {
    const cap = 1_000;
    const record = createProviderErrorLog(path, cap);
    for (let i = 0; i < 200; i++) record({ n: i, error: "x".repeat(60) });

    const files = readdirSync(join(dir, "logs"));
    expect(files.sort()).toEqual(["provider-errors.log", "provider-errors.log.1"]);
    for (const file of files) expect(statSync(join(dir, "logs", file)).size).toBeLessThanOrEqual(cap);
    expect(readFileSync(path, "utf8")).toContain('"n":199');
  });

  test("a failure to write never reaches the caller", () => {
    const record = createProviderErrorLog("/dev/null/nowhere.log", 1_000);

    expect(() => record({ error: "boom" })).not.toThrow();
    expect(existsSync("/dev/null/nowhere.log")).toBe(false);
  });
});
