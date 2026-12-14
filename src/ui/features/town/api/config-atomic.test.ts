/**
 * rfcclub/anima#761 review (lumina): the model-setting handler published `config.yaml` with `writeFile`, which
 * truncates the file before writing the replacement. A concurrent reader could then see an empty document with an
 * unchanged mtime and take it for a room that declares no store. Publication is now atomic — write a temp file in the
 * same directory and rename it over the original — so a reader sees either the whole old document or the whole new one.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleSetConfig } from "./config";

const CONFIG = `provider:
  type: anthropic
  model: claude-sonnet-4
identity:
  name: lena
`;

let roomsDir: string;

beforeEach(() => {
  roomsDir = mkdtempSync(join(tmpdir(), "town-config-"));
  mkdirSync(join(roomsDir, "lena"), { recursive: true });
  writeFileSync(join(roomsDir, "lena", "config.yaml"), CONFIG);
});
afterEach(() => { rmSync(roomsDir, { recursive: true, force: true }); });

function request(model: string): Request {
  return new Request("http://x/api/config", { method: "POST", body: JSON.stringify({ model }) });
}

describe("the model-setting handler publishes config.yaml atomically", () => {
  test("the inode changes, so a reader can never observe a truncated document", async () => {
    const configPath = join(roomsDir, "lena", "config.yaml");
    const before = statSync(configPath).ino;

    const res = await handleSetConfig(request("anthropic/claude-opus-4"), "lena", { roomsDir } as never);
    expect(res.status).toBe(200);

    // A rename installs a different inode; a truncating write keeps the old one. This is the observable difference
    // between the two publications, and the reason the reader's window cannot exist any more.
    expect(statSync(configPath).ino).not.toBe(before);
    expect(readFileSync(configPath, "utf-8")).toContain("model: claude-opus-4");
  });

  test("no temp file is left behind, and the content is complete", async () => {
    await handleSetConfig(request("anthropic/claude-opus-4"), "lena", { roomsDir } as never);

    const dir = join(roomsDir, "lena");
    const leftovers = [...new Bun.Glob("*.tmp*").scanSync({ cwd: dir })];
    expect(leftovers).toEqual([]);
    const text = readFileSync(join(dir, "config.yaml"), "utf-8");
    expect(text).toContain("identity:\n  name: lena");
    expect(text).toContain("model: claude-opus-4");
  });
});
