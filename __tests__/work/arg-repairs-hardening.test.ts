import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LoopHostTools } from "../../src/agents/loop";
import type { Provider, ProviderToolCall, ProviderToolDefinition } from "../../src/providers/interface";
import { SessionStore } from "../../src/memory/session-store";
import { SessionManager } from "../../src/session/manager";
import { loadWorkConfig } from "../../src/work/config";
import { loopAdapter } from "../../src/work/executor";
import { createPublisher } from "../../src/work/publish";
import { WorkStore } from "../../src/work/store";
import { createWorkTools } from "../../src/work/tools";
import { MemoryRepairStore, formatRepairMetrics, wrapToolsWithArgRepairs } from "../../src/work/arg-repairs";
import * as argRepairsMod from "../../src/work/arg-repairs";

async function loadToolErrors(): Promise<any | null> {
  try {
    const mod = await import("../../src/work/tool-errors");
    return typeof mod.formatInvalidPathForm === "function" ? mod : null;
  } catch {
    return null;
  }
}

const WRITE_DEF: ProviderToolDefinition = {
  name: "write",
  description: "Write a file.",
  parameters: {
    type: "object",
    properties: { path: { type: "string" }, content: { type: "string" } },
    required: ["path", "content"],
  },
};

test("golden: tools.ts and publish.ts preserve existing error literals and non-file:// behavior while file:// fails fast", async () => {
  const errs = await loadToolErrors();
  expect(errs).not.toBeNull();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "arg-repairs-golden-")));
  const root = join(dir, "root");
  const tree = join(root, "tree");
  const tmp = join(root, "tmp");
  const home = join(root, "home");
  for (const d of [tree, tmp, home]) mkdirSync(d, { recursive: true });
  writeFileSync(join(tree, "existing.txt"), "hello\n");
  const shim = join(dir, "no-sbx.sh");
  writeFileSync(shim, "#!/bin/sh\nshift 2\nexec \"$@\"\n");
  chmodSync(shim, 0o755);
  const workStore = WorkStore.open(":memory:", { rootBase: join(dir, "roots") });
  const tools = createWorkTools({
    root, tree, tmp, home, denyReadRoots: [], perCallMs: 5_000, parentEnv: { PATH: process.env.PATH }, binary: shim,
  });
  try {
    const run = (name: string, args: Record<string, unknown>) =>
      tools.execute({ id: "g", name, arguments: JSON.stringify(args) });
    // Exact byte-identical existing messages
    expect(await run("bash", {})).toBe("Error: bash needs a command (string)");
    expect(await run("read", {})).toBe("Error: read needs a path (string)");
    expect(await run("write", {})).toBe("Error: write needs a path (string)");
    expect(await run("write", { path: "a.txt" })).toBe("Error: write needs content (string)");
    expect(await run("edit", { path: "a.txt", new_string: "b" })).toBe("Error: edit needs path, old_string and new_string (strings)");
    const { work } = workStore.createWork({ repo: "rfcclub/anima", issue: 277, approvedDigest: "a".repeat(12), config: loadWorkConfig({}) });
    const pub = createPublisher({ base: "master" });
    expect(await pub(work, { action: "open-pr" })).toBe('Error: unknown publish action "open-pr"; use push or open_pr');

    // Valid and non-file:// paths behave unchanged
    expect(await run("read", { path: "existing.txt" })).toBe("hello\n");
    expect(await run("read", { path: join(tree, "existing.txt") })).toBe("hello\n");
    const missing = await run("read", { path: "missing.txt" });
    expect(missing).toContain("No such file or directory");

    // Only intended behavior change: file:// fails fast at validation with shared formatter
    expect(await run("read", { path: "file://existing.txt" })).toBe(errs.formatInvalidPathForm("read", "file://existing.txt"));
    expect(await run("write", { path: "file://a.txt", content: "x" })).toBe(errs.formatInvalidPathForm("write", "file://a.txt"));
    expect(await run("edit", { path: "file://a.txt", old_string: "a", new_string: "b" })).toBe(errs.formatInvalidPathForm("edit", "file://a.txt"));
  } finally {
    await tools.stopAll();
    workStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("post-execute bookkeeping errors never hide the real tool result or duplicate execution", async () => {
  const baseStore = new MemoryRepairStore({ agent: "finn", catalogId: "work-tools" });
  let failHit = false;
  const flakyStore = {
    agent: baseStore.agent,
    catalogId: baseStore.catalogId,
    maxEntries: baseStore.maxEntries,
    list: () => baseStore.list(),
    findMatches: (q: Parameters<MemoryRepairStore["findMatches"]>[0]) => baseStore.findMatches(q),
    record: (i: Parameters<MemoryRepairStore["record"]>[0]) => baseStore.record(i),
    recordHit: (id: string) => {
      if (failHit) throw new Error("hit store boom");
      baseStore.recordHit(id);
    },
    disable: (id: string) => baseStore.disable(id),
    enable: (id: string) => baseStore.enable(id),
    remove: (id: string) => baseStore.remove(id),
    pruneForSchemas: (m: ReadonlyMap<string, string>) => baseStore.pruneForSchemas(m),
  };
  const executed: Array<Record<string, unknown>> = [];
  const tools: LoopHostTools = {
    definitions: [WRITE_DEF],
    async execute(call: ProviderToolCall): Promise<string> {
      const parsed = JSON.parse(call.arguments) as Record<string, unknown>;
      executed.push(parsed);
      if (typeof parsed.path !== "string") return "Error: write needs a path (string)";
      if (typeof parsed.content !== "string") return "Error: write needs content (string)";
      return `wrote ${parsed.content.length} bytes to ${parsed.path}`;
    },
  };
  const wrapped = wrapToolsWithArgRepairs(tools, {
    store: flakyStore,
    workTree: "/work/tree",
    onRepair: () => { throw new Error("telemetry boom"); },
    onSummary: () => { throw new Error("summary boom"); },
  });
  await wrapped.execute({ id: "b1", name: "write", arguments: JSON.stringify({ Path: "src/a.ts", content: "hello" }) });
  failHit = true;
  let caughtMsg: string | null = null;
  let writeResult = "";
  try {
    writeResult = await wrapped.execute({ id: "b2", name: "write", arguments: JSON.stringify({ Path: "src/a.ts", content: "hello" }) });
  } catch (err) {
    caughtMsg = err instanceof Error ? err.message : String(err);
  }
  expect(caughtMsg).toBeNull();
  expect(writeResult).toBe("wrote 5 bytes to src/a.ts");
  expect(executed).toHaveLength(2);
  expect((wrapped.snapshotMetrics() as any).bookkeepingErrors).toBe(2);
  wrapped.flushSummary();
  expect((wrapped.snapshotMetrics() as any).bookkeepingErrors).toBe(3);
  expect(formatRepairMetrics(wrapped.snapshotMetrics())).toContain("bookkeeping_errors=3");
});

test("executor runs stopAll and endSession even when repair summary event sink throws", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "arg-repairs-exec-")));
  const workStore = WorkStore.open(":memory:", { rootBase: join(dir, "roots") });
  const sessions = new SessionStore(join(dir, "sessions.db"));
  const manager = new SessionManager({ store: sessions, maxTokens: 200_000 });
  try {
    const { work } = workStore.createWork({ repo: "rfcclub/anima", issue: 277, approvedDigest: "b".repeat(12), config: loadWorkConfig({}) });
    const reserved = workStore.reserveSession(work.workId, { jobId: "job-1", claimId: "claim-1" });
    if (!reserved.ok) throw new Error(`reserveSession failed: ${reserved.reason}`);
    const session = reserved.session;
    const ws = { root: work.root, tree: join(work.root, "tree"), tmp: join(work.root, "tmp"), home: join(work.root, "home") };
    for (const d of [ws.tree, ws.tmp, ws.home]) mkdirSync(d, { recursive: true });
    let ended = 0;
    const origEnd = sessions.endSession.bind(sessions);
    sessions.endSession = (id: string) => { ended += 1; origEnd(id); };
    const origAppend = workStore.appendEvent.bind(workStore);
    workStore.appendEvent = (workId: string, kind: string, detail: Record<string, unknown>) => {
      if (kind === "tool-arg-repair-summary") throw new Error("summary sink failed");
      return origAppend(workId, kind, detail);
    };
    let turn = 0;
    const fakeProvider: Provider = {
      name: "fake",
      async query() {
        turn += 1;
        if (turn === 1) {
          return {
            message: { role: "assistant", content: "pushing" },
            tool_calls: [{ id: "tc-1", name: "publish", arguments: JSON.stringify({ action: "push" }) }],
          };
        }
        return { message: { role: "assistant", content: '<DONE reason="done" />' } };
      },
    };
    const adapter = loopAdapter({
      store: workStore,
      sessionStore: sessions,
      sessionManager: manager,
      createProvider: async () => fakeProvider,
      loadIdentity: async () => ({ name: "finn", label: "Finn" }),
      issue: async () => ({ title: "Test", body: "Body" }),
      cloneSource: () => dir,
      publish: async () => "ok push",
      silentToolRepairs: true,
      handoffTurns: 0,
    });
    let caughtMsg: string | null = null;
    let res: Awaited<ReturnType<typeof adapter.run>> | null = null;
    try {
      res = await adapter.run({
        work,
        session,
        workspace: ws,
        claim: { id: "claim-1", jobId: "job-1" } as any,
        kind: "start",
        deadlineMs: 60_000,
        maxIterations: 4,
        signal: new AbortController().signal,
      });
    } catch (err) {
      caughtMsg = err instanceof Error ? err.message : String(err);
    }
    expect(caughtMsg).toBeNull();
    expect(res?.stopCause).toBe("done");
    expect(res?.cessation).toBe("proven");
    expect(ended).toBe(1);
  } finally {
    workStore.close();
    sessions.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("per-repo repair store path matches real WorkStore work.root layout and isolates repositories", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "arg-repairs-path-")));
  const rootBase = join(dir, "roots");
  const workStore = WorkStore.open(":memory:", { rootBase });
  const sessions = new SessionStore(join(dir, "sessions.db"));
  const manager = new SessionManager({ store: sessions, maxTokens: 200_000 });
  try {
    const { work: workA } = workStore.createWork({ repo: "rfcclub/anima", issue: 277, approvedDigest: "c".repeat(12), config: loadWorkConfig({ author: "finn" }) });
    const { work: workB } = workStore.createWork({ repo: "otherorg/otherrepo", issue: 1, approvedDigest: "d".repeat(12), config: loadWorkConfig({ author: "finn" }) });
    const expectedBaseA = join(rootBase, "rfcclub", "anima", "repairs");
    const expectedBaseB = join(rootBase, "otherorg", "otherrepo", "repairs");
    expect((argRepairsMod as any).repairBaseDirForWork?.(workA.root)).toBe(expectedBaseA);
    expect((argRepairsMod as any).repairBaseDirForWork?.(workB.root)).toBe(expectedBaseB);

    const reserved = workStore.reserveSession(workA.workId, { jobId: "job-path", claimId: "claim-path" });
    if (!reserved.ok) throw new Error(`reserveSession failed: ${reserved.reason}`);
    const ws = { root: workA.root, tree: join(workA.root, "tree"), tmp: join(workA.root, "tmp"), home: join(workA.root, "home") };
    for (const d of [ws.tree, ws.tmp, ws.home]) mkdirSync(d, { recursive: true });
    let turn = 0;
    const fakeProvider: Provider = {
      name: "fake",
      async query() {
        turn += 1;
        if (turn === 1) {
          return {
            message: { role: "assistant", content: "open pr" },
            tool_calls: [{ id: "tc-p1", name: "publish", arguments: JSON.stringify({ action: "open-pr" }) }],
          };
        }
        return { message: { role: "assistant", content: '<DONE reason="done" />' } };
      },
    };
    const adapter = loopAdapter({
      store: workStore, sessionStore: sessions, sessionManager: manager,
      createProvider: async () => fakeProvider,
      loadIdentity: async () => ({ name: "finn", label: "Finn" }),
      issue: async () => ({ title: "Test", body: "Body" }),
      cloneSource: () => dir,
      publish: async (_w, args) => `Error: unknown publish action ${JSON.stringify(String(args.action ?? ""))}; use push or open_pr`,
      silentToolRepairs: true,
      handoffTurns: 0,
    });
    await adapter.run({
      work: workA, session: reserved.session, workspace: ws,
      claim: { id: "claim-path", jobId: "job-path" } as any,
      kind: "start", deadlineMs: 60_000, maxIterations: 4, signal: new AbortController().signal,
    });

    const expectedFileA = join(expectedBaseA, "finn", "work-tools-publish.json");
    expect(existsSync(expectedFileA)).toBe(true);
    expect(existsSync(join(rootBase, "repairs", "finn", "work-tools-publish.json"))).toBe(false);
    expect(existsSync(join(expectedBaseB, "finn", "work-tools-publish.json"))).toBe(false);
  } finally {
    workStore.close();
    sessions.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("real createWorkTools passes out-of-band bash exit status so stdout '[exit code 3]' on exit 0 is credited while exit 3 is not", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "arg-repairs-oob-")));
  const root = join(dir, "root");
  const tree = join(root, "tree");
  const tmp = join(root, "tmp");
  const home = join(root, "home");
  for (const d of [tree, tmp, home]) mkdirSync(d, { recursive: true });
  const shim = join(dir, "no-sbx.sh");
  writeFileSync(shim, "#!/bin/sh\nshift 2\nexec \"$@\"\n");
  chmodSync(shim, 0o755);
  const workTools = createWorkTools({
    root, tree, tmp, home, denyReadRoots: [], perCallMs: 5_000, parentEnv: { PATH: process.env.PATH }, binary: shim, logCommand: () => {},
  });
  try {
    const store = new MemoryRepairStore({ agent: "finn", catalogId: "work-tools" });
    const events: Array<Record<string, unknown>> = [];
    const wrapped = wrapToolsWithArgRepairs(workTools, {
      store, workTree: tree, onRepair: (d) => events.push(d),
    });
    // Learn Command -> command
    await wrapped.execute({ id: "r0", name: "bash", arguments: JSON.stringify({ Command: "true" }) });
    expect(store.list()).toHaveLength(1);
    // Case B: real bash exit 0 printing literal "[exit code 3]\n" -> credited!
    const okMarker = await wrapped.execute({ id: "r1", name: "bash", arguments: JSON.stringify({ Command: "printf '[exit code 3]\\n'" }) });
    expect(okMarker).toBe("[exit code 3]\n");
    expect(store.list()[0]?.hits).toBe(1);
    expect(wrapped.snapshotMetrics().applied).toBe(1);
    // Case C: real bash exit 3 -> NOT credited!
    const failExit = await wrapped.execute({ id: "r2", name: "bash", arguments: JSON.stringify({ Command: "exit 3" }) });
    expect(failExit).toContain("[exit code 3]");
    expect(store.list()[0]?.hits).toBe(1);
    expect(wrapped.snapshotMetrics().applied).toBe(1);
    expect(events.map((e) => e.succeeded)).toEqual([true, false]);
  } finally {
    await workTools.stopAll();
    rmSync(dir, { recursive: true, force: true });
  }
});
