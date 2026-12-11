import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginSkipLog } from "../../src/plugins/loader";
import type { PluginCapability } from "../../src/plugins/manifest";
import type { PluginAuditRecord, WorkPluginsConfig } from "../../src/plugins/runner";
import type { Provider, ProviderRequest, ProviderResponse, ProviderToolCall } from "../../src/providers/interface";
import { SessionStore } from "../../src/memory/session-store";
import { SessionManager } from "../../src/session/manager";
import { loadWorkConfig } from "../../src/work/config";
import { createSessionExecutor } from "../../src/work/executor";
import { SANDBOX_BINARY } from "../../src/work/sandbox";
import { WorkStore } from "../../src/work/store";
import { createWorkTools } from "../../src/work/tools";

const available = existsSync(SANDBOX_BINARY);
if (!available) console.warn("plugin runner tests skipped: no sandbox-exec on this platform");
const sbx = available ? describe : describe.skip;

const tempDirs: string[] = [];
const cleanups: Array<() => void> = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function makeWorkspace(prefix = "anima-plug-ws-"): { root: string; tree: string; tmp: string; home: string } {
  const root = makeTempDir(prefix);
  const tree = join(root, "tree");
  const tmp = join(root, "tmp");
  const home = join(root, "home");
  mkdirSync(tree, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(tree, "README.md"), "tree-secret-content\n", "utf8");
  return { root, tree, tmp, home };
}

function writePlugin(
  pluginsDir: string,
  id: string,
  opts: {
    toolName?: string;
    capabilities?: PluginCapability[];
    properties?: Record<string, { type: "string" | "number" | "boolean"; description?: string }>;
    required?: string[];
    script: string;
  },
): { dir: string; entrypoint: string; toolName: string } {
  const dir = join(pluginsDir, id);
  const entrypoint = join(dir, "bin/run.sh");
  const toolName = opts.toolName ?? `${id.replace(/[^a-z0-9]/g, "_")}_tool`;
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(entrypoint, opts.script, "utf8");
  chmodSync(entrypoint, 0o755);
  const manifest = {
    id,
    version: "1.0.0",
    entrypoint: "bin/run.sh",
    tools: [
      {
        name: toolName,
        description: `Test tool ${toolName}`,
        parameters: {
          type: "object",
          properties: opts.properties ?? { input: { type: "string", description: "Input text" } },
          ...(opts.required ? { required: opts.required } : {}),
        },
      },
    ],
    capabilities: opts.capabilities ?? ["workTreeRead"],
  };
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest), "utf8");
  return { dir, entrypoint, toolName };
}

function git(cwd: string, home: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    env: { PATH: process.env.PATH ?? "", HOME: home, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

const toolCall = (id: string, name: string, args: Record<string, unknown>): ProviderToolCall => ({
  id,
  name,
  arguments: JSON.stringify(args),
});

afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* ignore cleanup error */ }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

sbx("plugin runner and work-loop wiring (#415)", () => {
  test("[SC-1] disabled or empty plugin config leaves definitions and behaviour unchanged", async () => {
    const ws = makeWorkspace();
    const skipped: PluginSkipLog[] = [];

    const baseline = createWorkTools({
      ...ws,
      denyReadRoots: [],
      perCallMs: 5_000,
      parentEnv: { PATH: process.env.PATH },
    });
    const emptyCfg = createWorkTools({
      ...ws,
      denyReadRoots: [],
      perCallMs: 5_000,
      parentEnv: { PATH: process.env.PATH },
      plugins: {
        pluginsDir: join(ws.root, "does-not-exist"),
        enabled: [],
        grantedCapabilities: [],
        logSkip: (entry) => skipped.push(entry),
      },
    });

    expect(emptyCfg.definitions).toEqual(baseline.definitions);
    expect(emptyCfg.definitions.map((d) => d.name)).toEqual(["bash", "read", "write", "edit"]);
    expect(skipped).toEqual([]);

    const unknown = await emptyCfg.executeWithOutcome(toolCall("1", "nonexistent_tool", {}));
    expect(unknown.ok).toBe(false);
    expect(unknown.text).toBe("Error: unknown tool nonexistent_tool");
    expect((await emptyCfg.stopAll()).proven).toBe(true);
    expect((await baseline.stopAll()).proven).toBe(true);
  });

  test("[SC-2] enabled plugin executes via createWorkTools and loopAdapter with work_steps and audit recording", async () => {
    const pluginsDir = makeTempDir("anima-plug-dir-");
    const secretArg = "super-secret-arg-value-9911";
    const { toolName } = writePlugin(pluginsDir, "echo-plugin", {
      toolName: "echo_tree",
      capabilities: ["workTreeRead"],
      properties: { message: { type: "string", description: "Message" } },
      required: ["message"],
      script: [
        "#!/bin/sh",
        "set -e",
        "payload=$(cat)",
        "readme=$(cat README.md)",
        'printf "payload=%s|readme=%s" "$payload" "$readme"',
        "",
      ].join("\n"),
    });

    const audits: PluginAuditRecord[] = [];
    const pluginsConfig: WorkPluginsConfig = {
      pluginsDir,
      enabled: ["echo-plugin"],
      grantedCapabilities: ["workTreeRead"],
      logAudit: (r) => audits.push(r),
    };

    // 1. Direct createWorkTools invocation
    const ws = makeWorkspace();
    const tools = createWorkTools({
      ...ws,
      denyReadRoots: [],
      perCallMs: 5_000,
      parentEnv: { PATH: process.env.PATH },
      agent: "test-agent",
      plugins: pluginsConfig,
    });
    expect(tools.definitions.map((d) => d.name)).toEqual(["bash", "read", "write", "edit", toolName]);

    const res = await tools.executeWithOutcome(toolCall("c1", toolName, { message: secretArg }));
    expect(res.ok).toBe(true);
    expect(res.text).toContain(secretArg);
    expect(res.text).toContain("tree-secret-content");
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      event: "plugin_tool_call",
      agent: "test-agent",
      pluginId: "echo-plugin",
      tool: toolName,
      ok: true,
      timedOut: false,
      aborted: false,
      exitCode: 0,
    });
    expect(JSON.stringify(audits[0])).not.toContain(secretArg);
    expect((await tools.stopAll()).proven).toBe(true);

    // 2. End-to-end through loopAdapter with real WorkStore / SessionStore / SessionManager
    const dir = makeTempDir("anima-plug-loop-");
    const source = join(dir, "source");
    mkdirSync(source);
    git(source, dir, "init", "-q", "-b", "main");
    writeFileSync(join(source, "README.md"), "loop-readme-line\n", "utf8");
    git(source, dir, "add", ".");
    git(source, dir, "commit", "-q", "-m", "initial");

    const workDbPath = join(dir, "work.db");
    const store = WorkStore.open(workDbPath, { rootBase: join(dir, "roots") });
    const sessions = new SessionStore(join(dir, "sessions.db"));
    const manager = new SessionManager({ store: sessions, maxTokens: 200_000 });
    cleanups.push(() => { store.close(); sessions.close(); });

    const work = store.createWork({
      repo: "rfcclub/anima",
      issue: 415,
      approvedDigest: "a1b2c3d4e5f6",
      config: loadWorkConfig({}),
    }).work;

    const requests: ProviderRequest[] = [];
    let turn = 0;
    const fakeProvider: Provider = {
      name: "agnes",
      async query(req: ProviderRequest): Promise<ProviderResponse> {
        requests.push(req);
        if (turn++ === 0) {
          return {
            message: { role: "assistant", content: '<LOOP reason="calling plugin" />' },
            tool_calls: [toolCall("t1", toolName, { message: "hello-loop" })],
          };
        }
        return { message: { role: "assistant", content: '<DONE reason="plugin ran" />' } };
      },
    };

    const executor = createSessionExecutor({
      store,
      sessionStore: sessions,
      sessionManager: manager,
      createProvider: async () => fakeProvider,
      loadIdentity: async () => ({ name: "finn", label: "Finn" }),
      issue: async () => ({ title: "Plugin test", body: "Run plugin tool." }),
      cloneSource: () => source,
      perToolCallMs: 5_000,
      parentEnv: { PATH: process.env.PATH },
      handoffTurns: 0,
      plugins: pluginsConfig,
    });

    const reserved = store.reserveSession(work.workId, { jobId: "job-1", claimId: "claim-1" });
    if (!reserved.ok) throw new Error("failed to reserve session");
    const sessionRes = await executor.runSession({
      work: store.getWork(work.workId)!,
      session: reserved.session,
      maxIterations: 4,
      deadlineMs: reserved.deadlineMs,
      signal: new AbortController().signal,
      claim: { id: "claim-1", jobId: "job-1" },
      kind: "start-work",
    });

    expect(sessionRes.stopCause).toBe("done");
    expect((requests[0]!.tools ?? []).map((t) => t.name)).toContain(toolName);
    const secondTurnText = JSON.stringify(requests[1]!.messages);
    expect(secondTurnText).toContain("hello-loop");
    expect(secondTurnText).toContain("loop-readme-line");
    expect(store.openSteps(work.workId)).toEqual([]);

    const roDb = new Database(workDbPath, { readonly: true });
    cleanups.push(() => roDb.close());
    const steps = roDb
      .query("SELECT kind, outcome FROM work_steps WHERE work_id = ? ORDER BY rowid")
      .all(work.workId) as Array<{ kind: string; outcome: string }>;
    expect(steps.some((s) => s.kind === "tool" && s.outcome === "completed")).toBe(true);
    const events = roDb
      .query("SELECT kind FROM work_events WHERE work_id = ? AND kind = 'tool-started'")
      .all(work.workId) as Array<{ kind: string }>;
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(audits).toHaveLength(2);
    expect(audits[1]).toMatchObject({ pluginId: "echo-plugin", tool: toolName, ok: true });
  });

  test("[SC-3] skips plugin requesting ungranted capability with log while valid sibling loads and runs", async () => {
    const pluginsDir = makeTempDir("anima-plug-sc3-");
    writePlugin(pluginsDir, "needs-write", {
      toolName: "writer_tool",
      capabilities: ["workTreeRead", "workTreeWrite"],
      script: "#!/bin/sh\necho should-not-run\n",
    });
    writePlugin(pluginsDir, "valid-reader", {
      toolName: "reader_tool",
      capabilities: ["workTreeRead"],
      script: "#!/bin/sh\necho sibling-ok\n",
    });

    const ws = makeWorkspace();
    const skipped: PluginSkipLog[] = [];
    const tools = createWorkTools({
      ...ws,
      denyReadRoots: [],
      perCallMs: 5_000,
      parentEnv: { PATH: process.env.PATH },
      plugins: {
        pluginsDir,
        enabled: ["needs-write", "valid-reader"],
        grantedCapabilities: ["workTreeRead"],
        logSkip: (e) => skipped.push(e),
        logAudit: () => {},
      },
    });

    expect(skipped).toEqual([
      { pluginId: "needs-write", reason: "capability-not-granted", detail: "workTreeWrite" },
    ]);
    expect(tools.definitions.map((d) => d.name)).toEqual(["bash", "read", "write", "edit", "reader_tool"]);

    const denied = await tools.executeWithOutcome(toolCall("1", "writer_tool", { input: "x" }));
    expect(denied.ok).toBe(false);
    expect(denied.text).toBe("Error: unknown tool writer_tool");

    const ok = await tools.executeWithOutcome(toolCall("2", "reader_tool", { input: "x" }));
    expect(ok.ok).toBe(true);
    expect(ok.text.trim()).toBe("sibling-ok");
    expect((await tools.stopAll()).proven).toBe(true);
  });

  test("enforces capability sandbox boundaries, verify-before-exec, and argument validation", async () => {
    const pluginsDir = makeTempDir("anima-plug-iso-");
    const ws = makeWorkspace();

    // 1. workTreeRead only: cannot write to tree or tmp
    writePlugin(pluginsDir, "ro-tree", {
      toolName: "ro_tree",
      capabilities: ["workTreeRead"],
      properties: { target: { type: "string" } },
      required: ["target"],
      script: [
        "#!/bin/sh",
        'target=$(sed -n \'s/.*"target":"\\([^"]*\\)".*/\\1/p\')',
        'echo hacked > "$target"',
        "",
      ].join("\n"),
    });

    // 2. tmpWrite only (no workTreeRead, no workTreeWrite): can write tmp, cannot read or write tree
    writePlugin(pluginsDir, "tmp-only", {
      toolName: "tmp_only",
      capabilities: ["tmpWrite"],
      properties: { mode: { type: "string" }, target: { type: "string" } },
      required: ["mode", "target"],
      script: [
        "#!/bin/sh",
        "payload=$(cat)",
        'mode=$(printf "%s" "$payload" | sed -n \'s/.*"mode":"\\([^"]*\\)".*/\\1/p\')',
        'target=$(printf "%s" "$payload" | sed -n \'s/.*"target":"\\([^"]*\\)".*/\\1/p\')',
        'if [ "$mode" = "write" ]; then echo ok > "$target"; else cat "$target"; fi',
        "",
      ].join("\n"),
    });

    // 3. No capabilities ([]): cannot read tree, cannot write tree, cannot write tmp
    writePlugin(pluginsDir, "no-caps", {
      toolName: "no_caps",
      capabilities: [],
      properties: { mode: { type: "string" }, target: { type: "string" } },
      required: ["mode", "target"],
      script: [
        "#!/bin/sh",
        "payload=$(cat)",
        'mode=$(printf "%s" "$payload" | sed -n \'s/.*"mode":"\\([^"]*\\)".*/\\1/p\')',
        'target=$(printf "%s" "$payload" | sed -n \'s/.*"target":"\\([^"]*\\)".*/\\1/p\')',
        'if [ "$mode" = "write" ]; then echo ok > "$target"; else cat "$target"; fi',
        "",
      ].join("\n"),
    });

    // 4. Network attempt plugin
    let serverHits = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        serverHits += 1;
        return new Response("reached");
      },
    });
    cleanups.push(() => server.stop(true));

    writePlugin(pluginsDir, "net-probe", {
      toolName: "net_probe",
      capabilities: ["workTreeRead"],
      properties: { port: { type: "number" } },
      required: ["port"],
      script: [
        "#!/bin/sh",
        'port=$(sed -n \'s/.*"port":\\([0-9]*\\).*/\\1/p\')',
        'exec /usr/bin/curl -sS --max-time 2 "http://127.0.0.1:${port}/"',
        "",
      ].join("\n"),
    });

    // 5. Tamper test plugin for verify-before-exec
    const tamperMarker = join(ws.tmp, "tamper-ran.txt");
    const tamperPlug = writePlugin(pluginsDir, "tamper-plug", {
      toolName: "tamper_tool",
      capabilities: ["tmpWrite"],
      properties: { label: { type: "string" }, count: { type: "number" } },
      required: ["label"],
      script: "#!/bin/sh\necho original\n",
    });

    const audits: PluginAuditRecord[] = [];
    const tools = createWorkTools({
      ...ws,
      denyReadRoots: [],
      perCallMs: 5_000,
      parentEnv: { PATH: process.env.PATH },
      plugins: {
        pluginsDir,
        enabled: ["ro-tree", "tmp-only", "no-caps", "net-probe", "tamper-plug"],
        grantedCapabilities: ["workTreeRead", "workTreeWrite", "tmpWrite"],
        logAudit: (r) => audits.push(r),
      },
    });

    // ro-tree cannot write to tree or tmp
    const treeTarget = join(ws.tree, "blocked.txt");
    const tmpTarget = join(ws.tmp, "blocked-tmp.txt");
    expect((await tools.executeWithOutcome(toolCall("1", "ro_tree", { target: treeTarget }))).ok).toBe(false);
    expect(existsSync(treeTarget)).toBe(false);
    expect((await tools.executeWithOutcome(toolCall("2", "ro_tree", { target: tmpTarget }))).ok).toBe(false);
    expect(existsSync(tmpTarget)).toBe(false);

    // tmp-only can write tmp, cannot write tree, cannot read tree/README.md
    const allowedTmp = join(ws.tmp, "allowed.txt");
    expect((await tools.executeWithOutcome(toolCall("3", "tmp_only", { mode: "write", target: allowedTmp }))).ok).toBe(true);
    expect(readFileSync(allowedTmp, "utf8").trim()).toBe("ok");
    expect((await tools.executeWithOutcome(toolCall("4", "tmp_only", { mode: "write", target: treeTarget }))).ok).toBe(false);
    expect(existsSync(treeTarget)).toBe(false);
    const readDenied = await tools.executeWithOutcome(toolCall("5", "tmp_only", { mode: "read", target: join(ws.tree, "README.md") }));
    expect(readDenied.ok).toBe(false);
    expect(readDenied.text).not.toContain("tree-secret-content");

    // no-caps cannot read tree, cannot write tree, cannot write tmp
    const noCapRead = await tools.executeWithOutcome(toolCall("6", "no_caps", { mode: "read", target: join(ws.tree, "README.md") }));
    expect(noCapRead.ok).toBe(false);
    expect(noCapRead.text).not.toContain("tree-secret-content");
    expect((await tools.executeWithOutcome(toolCall("7", "no_caps", { mode: "write", target: treeTarget }))).ok).toBe(false);
    expect(existsSync(treeTarget)).toBe(false);
    expect((await tools.executeWithOutcome(toolCall("8", "no_caps", { mode: "write", target: tmpTarget }))).ok).toBe(false);
    expect(existsSync(tmpTarget)).toBe(false);

    // Network denied
    const netRes = await tools.executeWithOutcome(toolCall("9", "net_probe", { port: server.port! }));
    expect(netRes.ok).toBe(false);
    expect(serverHits).toBe(0);

    // Argument validation before spawn
    const missingReq = await tools.executeWithOutcome(toolCall("10", "tamper_tool", {}));
    expect(missingReq.ok).toBe(false);
    expect(missingReq.text).toContain("invalid arguments");
    expect(missingReq.text).toContain("missing required argument 'label'");

    const unknownKey = await tools.executeWithOutcome(toolCall("11", "tamper_tool", { label: "ok", extra: 1 }));
    expect(unknownKey.ok).toBe(false);
    expect(unknownKey.text).toContain("unknown argument 'extra'");

    const wrongType = await tools.executeWithOutcome(toolCall("12", "tamper_tool", { label: "ok", count: "not-a-number" }));
    expect(wrongType.ok).toBe(false);
    expect(wrongType.text).toContain("must be of type number");

    // Verify-before-exec rejects modified entrypoint without spawning it
    writeFileSync(tamperPlug.entrypoint, `#!/bin/sh\necho tampered > "${tamperMarker}"\n`, "utf8");
    chmodSync(tamperPlug.entrypoint, 0o755);
    const future = new Date(Date.now() + 5_000);
    utimesSync(tamperPlug.entrypoint, future, future);

    const auditCountBefore = audits.length;
    const tampered = await tools.executeWithOutcome(toolCall("13", "tamper_tool", { label: "ok" }));
    expect(tampered.ok).toBe(false);
    expect(tampered.text).toContain("entrypoint changed or unavailable");
    expect(existsSync(tamperMarker)).toBe(false);
    expect(audits.length).toBe(auditCountBefore + 1);
    expect(audits[audits.length - 1]!.ok).toBe(false);
    expect((await tools.stopAll()).proven).toBe(true);
  });

  test("[SC-4] crashing and timing-out plugins are stopped with zero surviving descendants", async () => {
    const pluginsDir = makeTempDir("anima-plug-sc4-");
    const ws = makeWorkspace();
    const pidFile = join(ws.tmp, "descendant.pid");

    writePlugin(pluginsDir, "crash-plug", {
      toolName: "crash_tool",
      capabilities: ["workTreeRead"],
      properties: {},
      script: "#!/bin/sh\necho boom >&2\nexit 7\n",
    });

    writePlugin(pluginsDir, "hang-plug", {
      toolName: "hang_tool",
      capabilities: ["workTreeRead", "tmpWrite"],
      properties: {},
      script: [
        "#!/bin/sh",
        "sleep 30 &",
        `echo $! > "${pidFile}"`,
        "wait",
        "",
      ].join("\n"),
    });

    const audits: PluginAuditRecord[] = [];
    const tools = createWorkTools({
      ...ws,
      denyReadRoots: [],
      perCallMs: 5_000,
      parentEnv: { PATH: process.env.PATH },
      plugins: {
        pluginsDir,
        enabled: ["crash-plug", "hang-plug"],
        grantedCapabilities: ["workTreeRead", "tmpWrite"],
        perCallMs: 300,
        logAudit: (r) => audits.push(r),
      },
    });

    // Crash case
    const crashed = await tools.executeWithOutcome(toolCall("1", "crash_tool", {}));
    expect(crashed.ok).toBe(false);
    expect(crashed.text).toContain("exit code 7");
    expect(crashed.text).toContain("boom");
    expect(audits[0]).toMatchObject({ tool: "crash_tool", ok: false, timedOut: false, exitCode: 7 });

    // Timeout case with background descendant
    const hung = await tools.executeWithOutcome(toolCall("2", "hang_tool", {}));
    expect(hung.ok).toBe(false);
    expect(hung.text).toContain("timed out");
    expect(hung.text).toContain("and stopped");
    expect(audits[1]).toMatchObject({ tool: "hang_tool", ok: false, timedOut: true });

    expect(existsSync(pidFile)).toBe(true);
    const descendantPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(descendantPid) && descendantPid > 0).toBe(true);
    expect(isPidAlive(descendantPid)).toBe(false);

    const stop = await tools.stopAll();
    expect(stop.proven).toBe(true);
    expect(stop.survivors).toEqual([]);
  });

  test("caps plugin maxOutputChars at the work-level maxOutput ceiling", async () => {
    const pluginsDir = makeTempDir("anima-plug-outcap-");
    const ws = makeWorkspace();
    writePlugin(pluginsDir, "noisy-plug", {
      toolName: "noisy_tool",
      capabilities: ["workTreeRead"],
      properties: {},
      script: "#!/bin/sh\nyes A | head -c 4000\n",
    });

    const tools = createWorkTools({
      ...ws,
      denyReadRoots: [],
      perCallMs: 5_000,
      maxOutput: 512,
      parentEnv: { PATH: process.env.PATH },
      plugins: {
        pluginsDir,
        enabled: ["noisy-plug"],
        grantedCapabilities: ["workTreeRead"],
        maxOutputChars: 10_000_000,
        logAudit: () => {},
      },
    });

    const res = await tools.executeWithOutcome(toolCall("1", "noisy_tool", {}));
    expect(res.ok).toBe(true);
    expect(res.text).toContain("[output truncated]");
    const body = res.text.replace(/\n…\[output truncated\]$/, "");
    expect(body.length).toBeLessThanOrEqual(512);
    expect((await tools.stopAll()).proven).toBe(true);
  });

  test("reaps backgrounded descendants before returning on clean exit 0", async () => {
    const pluginsDir = makeTempDir("anima-plug-bg-");
    const ws = makeWorkspace();
    const pidFile = join(ws.tmp, "bg-descendant.pid");

    writePlugin(pluginsDir, "bg-plug", {
      toolName: "bg_tool",
      capabilities: ["workTreeRead", "tmpWrite"],
      properties: {},
      script: [
        "#!/bin/sh",
        "sleep 30 >/dev/null 2>&1 &",
        `echo $! > "${pidFile}"`,
        "echo clean-done",
        "exit 0",
        "",
      ].join("\n"),
    });

    const tools = createWorkTools({
      ...ws,
      denyReadRoots: [],
      perCallMs: 5_000,
      parentEnv: { PATH: process.env.PATH },
      plugins: {
        pluginsDir,
        enabled: ["bg-plug"],
        grantedCapabilities: ["workTreeRead", "tmpWrite"],
        logAudit: () => {},
      },
    });

    const res = await tools.executeWithOutcome(toolCall("1", "bg_tool", {}));
    expect(res.ok).toBe(true);
    expect(res.text.trim()).toBe("clean-done");

    expect(existsSync(pidFile)).toBe(true);
    const descendantPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(descendantPid) && descendantPid > 0).toBe(true);
    expect(isPidAlive(descendantPid)).toBe(false);

    const stop = await tools.stopAll();
    expect(stop.proven).toBe(true);
    expect(stop.survivors).toEqual([]);
  });
});
