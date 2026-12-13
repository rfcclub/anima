import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentSourceReloader,
  changedSources,
  stampSources,
  type SourceStamp,
} from "./agent-source-reload";

let root: string | undefined;

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function workspace(): { boot: string; instructions: string } {
  root = mkdtempSync(join(tmpdir(), "agent-source-reload-"));
  const boot = join(root, "SOUL.md");
  const instructions = join(root, "AGENTS.md");
  writeFileSync(boot, "old soul\n", "utf-8");
  writeFileSync(instructions, "instructions\n", "utf-8");
  return { boot, instructions };
}

/** Fake loader: every call counts as a (re)read of the source files it reports. */
function reloaderFor(sources: readonly string[], log: string[] = []) {
  let loads = 0;
  const reloader = new AgentSourceReloader<{ contents: string }, { contents: string }>({
    load: async () => {
      loads++;
      const contents = await Promise.all(sources.map((path) => Bun.file(path).text().catch(() => "")));
      return { agent: { contents: contents.join("\n") }, sourceFiles: sources };
    },
    compilerFor: (agent) => ({ contents: agent.contents }),
    log: (level, message, fields) => log.push(`${level}:${message}:${JSON.stringify(fields ?? {})}`),
  });
  return { reloader, loads: () => loads, log };
}

/** Touch a file far enough into the future that a coarse filesystem clock cannot hide the edit. */
function edit(path: string, content: string): void {
  writeFileSync(path, content, "utf-8");
  const stamp = Date.now() / 1000 + 5;
  utimesSync(path, stamp, stamp);
}

test("pickup: an edited source file is re-read on the next compile", async () => {
  const { boot, instructions } = workspace();
  const { reloader, loads } = reloaderFor([boot, instructions]);

  const before = await reloader.current();
  expect(before.compiler.contents).toContain("old soul");

  edit(boot, "new soul\n");

  const after = await reloader.current();
  expect(after.compiler.contents).toContain("new soul");
  expect(after.compiler.contents).not.toContain("old soul");
  expect(loads()).toBe(2);
});

test("no-op: unchanged sources are not re-read", async () => {
  const { boot, instructions } = workspace();
  const { reloader, loads, log } = reloaderFor([boot, instructions]);

  await reloader.current();
  await reloader.current();
  await reloader.current();

  expect(loads()).toBe(1);
  expect(log).toEqual([]);
});

test("logging: a reload names only the files that changed", async () => {
  const { boot, instructions } = workspace();
  const { reloader, log } = reloaderFor([boot, instructions]);

  await reloader.current();
  edit(instructions, "changed instructions\n");
  await reloader.current();

  expect(log).toHaveLength(1);
  expect(log[0]).toContain("identity sources reloaded");
  expect(log[0]).toContain("AGENTS.md");
  expect(log[0]).not.toContain("SOUL.md");
});

test("isolation: one agent's reload does not re-read another agent's sources", async () => {
  const first = workspace();
  const firstState = reloaderFor([first.boot, first.instructions]);
  await firstState.reloader.current();

  const otherRoot = mkdtempSync(join(tmpdir(), "agent-source-reload-other-"));
  const otherBoot = join(otherRoot, "SOUL.md");
  writeFileSync(otherBoot, "other soul\n", "utf-8");
  const secondState = reloaderFor([otherBoot]);
  await secondState.reloader.current();

  edit(otherBoot, "other soul v2\n");
  await secondState.reloader.current();

  expect(firstState.loads()).toBe(1);
  expect(secondState.loads()).toBe(2);
  rmSync(otherRoot, { recursive: true, force: true });
});

test("a failed reload keeps the last good projection instead of failing the join", async () => {
  const { boot } = workspace();
  const log: string[] = [];
  let loads = 0;
  const reloader = new AgentSourceReloader<{ contents: string }, { contents: string }>({
    load: async () => {
      loads++;
      if (loads > 1) throw new Error("source vanished mid-edit");
      return { agent: { contents: "old soul" }, sourceFiles: [boot] };
    },
    compilerFor: (agent) => ({ contents: agent.contents }),
    log: (level, message) => log.push(`${level}:${message}`),
  });

  await reloader.current();
  edit(boot, "new soul\n");

  const kept = await reloader.current();
  expect(kept.compiler.contents).toBe("old soul");
  expect(log.some((line) => line.startsWith("warn:"))).toBe(true);
});

test("an edit during the load is still detected: stamps describe what was read", async () => {
  const { boot } = workspace();
  const log: string[] = [];
  let loads = 0;
  const reloader = new AgentSourceReloader<{ contents: string }, { contents: string }>({
    load: async () => {
      loads++;
      // Stamp before reading, exactly like the real loader does.
      const stamps = stampSources([boot]);
      const contents = await Bun.file(boot).text();
      if (loads === 1) {
        // The operator saves the file while the load is still running: the projection holds
        // the old text but a post-read stamp would describe the new one.
        await Bun.sleep(50);
        edit(boot, "edited during load\n");
        await Bun.sleep(10);
      }
      return { agent: { contents }, sourceFiles: [boot], stamps };
    },
    compilerFor: (agent) => ({ contents: agent.contents }),
    log: (level, message) => log.push(`${level}:${message}`),
  });

  const first = await reloader.current();
  expect(first.compiler.contents).toBe("old soul\n");

  const second = await reloader.current();
  expect(second.compiler.contents).toBe("edited during load\n");
  expect(loads).toBe(2);
});

test("changedSources reports touched, added and removed paths", () => {
  const a = join(tmpdir(), "a.md");
  const b = join(tmpdir(), "b.md");
  const c = join(tmpdir(), "c.md");
  const before: Record<string, SourceStamp | undefined> = {
    [a]: { mtimeMs: 1, size: 1 },
    [b]: { mtimeMs: 1, size: 1 },
  };
  const after: Record<string, SourceStamp | undefined> = {
    [a]: { mtimeMs: 2, size: 1 },
    [c]: { mtimeMs: 1, size: 1 },
  };

  expect(changedSources(before, after).sort()).toEqual([a, b, c].sort());
});

test("stampSources records a real file and leaves a missing one undefined", () => {
  const { boot } = workspace();
  const missing = join(root!, "missing.md");

  const stamps = stampSources([boot, missing]);

  expect(stamps[boot]?.size).toBe("old soul\n".length);
  expect(stamps[boot]?.mtimeMs).toBeGreaterThan(0);
  expect(stamps[missing]).toBeUndefined();
});
