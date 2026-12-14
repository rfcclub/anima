import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SessionStore } from "../../src/memory/session-store";
import { resetIdleSessions } from "../../src/session/reset-idle-sessions";

test("CLI talk protects its session while a provider call is pending", async () => {
  const root = mkdtempSync(join(tmpdir(), "foreground-cli-"));
  const home = join(root, ".anima"), rooms = join(home, "rooms"), room = join(rooms, "finn");
  const providers = join(home, "providers.d"), db = join(home, "sessions.db");
  mkdirSync(room, { recursive: true });
  mkdirSync(providers, { recursive: true });
  for (const name of ["AGENTS.md", "SOUL.md", "MEMORY.md"]) writeFileSync(join(room, name), "test");
  writeFileSync(join(room, "config.yaml"), JSON.stringify({
    identity: { name: "finn", label: "Finn", identityAnchor: "test" },
    provider: { type: "fixture", model: "fixture-model" },
    policy: { allowedRoots: [root], allowedTools: [] },
    memory: { store: "jsonl" },
    session: { defaultMode: "plan", compactThreshold: 50 },
    boot: { gene: "AGENTS.md", soul: "SOUL.md", sessionContext: ["MEMORY.md"] },
  }));
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolveStarted) => { entered = resolveStarted; });
  const waitForRelease = new Promise<void>((resolveRelease) => { release = resolveRelease; });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() {
    entered();
    await waitForRelease;
    return Response.json({ choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }] });
  } });
  writeFileSync(join(providers, "fixture.yaml"), JSON.stringify({
    id: "fixture", label: "fixture", baseUrl: `http://127.0.0.1:${server.port}/v1`, api: "openai-completions", apiKey: "fixture", models: [{ id: "fixture-model" }],
  }));
  const store = new SessionStore(db);
  const previous = store.createSession("finn", "talk");
  store.appendTurn(previous.id, "user", "old context");
  const child = Bun.spawn([process.execPath, resolve("src/cli.ts"), "talk", "-a", "finn", "-m", "hello", "--provider", "fixture", "--model", "fixture-model"], {
    env: { PATH: process.env.PATH ?? "", HOME: root, ANIMA_HOME: home, ANIMA_ROOMS_DIR: rooms, ANIMA_SESSIONS_DB: db, TMPDIR: root },
    stdout: "pipe", stderr: "pipe",
  });
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();
  let released = false;
  try {
    await Promise.race([
      started,
      child.exited.then(async (code) => { throw new Error(`CLI exited ${code}: ${await stderr}`); }),
      Bun.sleep(10_000).then(() => { throw new Error("CLI provider did not start"); }),
    ]);
    expect(store.sessionActivity(previous.id).foregroundCount).toBe(1);
    const reset = await resetIdleSessions({ store, agents: ["finn"], idleMs: 0 });
    expect(reset.reset).toEqual([]);
    expect(store.getSession(previous.id)?.ended).toBeNull();
    release();
    released = true;
    expect(await child.exited).toBe(0);
    expect(await stdout).toContain("done");
    expect(store.sessionActivity(previous.id).foregroundCount).toBe(0);
  } finally {
    if (!released) release();
    child.kill();
    await child.exited;
    await Promise.all([stdout, stderr]);
    server.stop(true);
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
