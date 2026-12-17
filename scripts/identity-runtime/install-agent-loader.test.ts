import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const INSTALL = join(import.meta.dir, "install-agent-loader.sh");
const LOADER = join(import.meta.dir, "agent-loader.sh");

async function install(dir: string) {
  const proc = Bun.spawn(["sh", INSTALL], { env: { ...process.env, AGENT_LOADER_INSTALL_DIR: dir }, stdout: "pipe", stderr: "pipe" });
  const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  return { stderr, code };
}

test("creates the directory and a symlink to agent-loader.sh", async () => {
  const dir = join(mkdtempSync(join(tmpdir(), "install-")), "scripts");
  expect((await install(dir)).code).toBe(0);
  expect(readlinkSync(join(dir, "agent-loader"))).toBe(LOADER);
});

test("is idempotent and repoints a stale symlink", async () => {
  const dir = mkdtempSync(join(tmpdir(), "install-"));
  symlinkSync("/nonexistent/old-agent-loader.sh", join(dir, "agent-loader"));
  expect((await install(dir)).code).toBe(0);
  expect((await install(dir)).code).toBe(0);
  expect(readlinkSync(join(dir, "agent-loader"))).toBe(LOADER);
});

test("refuses to overwrite a regular file and leaves it untouched", async () => {
  const dir = mkdtempSync(join(tmpdir(), "install-"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "agent-loader"), "MINE");
  const result = await install(dir);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("not a symlink");
  expect(lstatSync(join(dir, "agent-loader")).isSymbolicLink()).toBe(false);
  expect(readFileSync(join(dir, "agent-loader"), "utf8")).toBe("MINE");
});

test("links the in-repo main-host launchers where the loader looks for them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "install-"));
  expect((await install(dir)).code).toBe(0);
  const kiro = join(dir, "kiro", "kiroia");
  expect(lstatSync(kiro).isSymbolicLink()).toBe(true);
  expect(readlinkSync(kiro)).toBe(join(import.meta.dir, "launchers", "kiro", "kiroia"));
  // Windows launchers only run on Windows.
  expect(existsSync(join(dir, "win32"))).toBe(false);
});

test("is idempotent for launchers and never replaces a real launcher file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "install-"));
  expect((await install(dir)).code).toBe(0);
  expect((await install(dir)).code).toBe(0);

  rmSync(join(dir, "kiro", "kiroia"));
  mkdirSync(join(dir, "kiro"), { recursive: true });
  writeFileSync(join(dir, "kiro", "kiroia"), "MINE");
  const result = await install(dir);
  expect(result.code).toBe(0);
  expect(result.stderr).toContain("leaving it");
  expect(readFileSync(join(dir, "kiro", "kiroia"), "utf8")).toBe("MINE");
});
