import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LoopHostTools } from "../../src/agents/loop";
import type { ProviderToolCall, ProviderToolDefinition } from "../../src/providers/interface";
import { loadWorkConfig } from "../../src/work/config";
import { WorkStore } from "../../src/work/store";

async function loadArgRepairs(): Promise<any | null> {
  try {
    const mod = await import("../../src/work/arg-repairs");
    return typeof mod.wrapToolsWithArgRepairs === "function" ? mod : null;
  } catch {
    return null;
  }
}

async function loadToolErrors(): Promise<any | null> {
  try {
    const mod = await import("../../src/work/tool-errors");
    return typeof mod.formatInvalidPathForm === "function" ? mod : null;
  } catch {
    return null;
  }
}

const SAMPLE_DEFS: ProviderToolDefinition[] = [
  {
    name: "edit",
    description: "Replace first occurrence of old_string with new_string in a file.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        old_string: { type: "string" },
        new_string: { type: "string" },
      },
      required: ["path", "old_string", "new_string"],
    },
  },
  {
    name: "publish",
    description: "Publish work branch or open PR.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["push", "open_pr"] },
        title: { type: "string" },
        body: { type: "string" },
      },
      required: ["action"],
    },
  },
  {
    name: "read",
    description: "Read a file.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
      },
      required: ["path"],
    },
  },
  {
    name: "write",
    description: "Write a file.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "bash",
    description: "Run shell command.",
    parameters: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
  },
];

function makeFakeTools(
  overrides: {
    defs?: ProviderToolDefinition[];
    onExecute?: (call: ProviderToolCall, parsed: Record<string, unknown>) => string;
  } = {},
): { tools: LoopHostTools; executed: Array<{ name: string; args: Record<string, unknown> }> } {
  const executed: Array<{ name: string; args: Record<string, unknown> }> = [];
  const tools: LoopHostTools = {
    definitions: overrides.defs ?? SAMPLE_DEFS,
    async execute(call: ProviderToolCall): Promise<string> {
      const parsed = JSON.parse(call.arguments) as Record<string, unknown>;
      executed.push({ name: call.name, args: parsed });
      if (overrides.onExecute) return overrides.onExecute(call, parsed);
      if (call.name === "edit") {
        if (typeof parsed.path !== "string" || typeof parsed.old_string !== "string" || typeof parsed.new_string !== "string") {
          return "Error: edit needs path, old_string and new_string (strings)";
        }
        if (parsed.path.startsWith("file://")) return `Error: edit path must be a work-tree file path, not a URI (${parsed.path})`;
        return `edited ${parsed.path}`;
      }
      if (call.name === "publish") {
        if (parsed.action !== "push" && parsed.action !== "open_pr") {
          return `Error: unknown publish action ${JSON.stringify(String(parsed.action ?? ""))}; use push or open_pr`;
        }
        return `published ${parsed.action}`;
      }
      if (call.name === "read") {
        if (typeof parsed.path !== "string") return "Error: read needs a path (string)";
        if (parsed.path.startsWith("file://") || parsed.path.startsWith("/workspace/")) {
          return `Error: read path must be a work-tree file path, not a URI (${parsed.path})`;
        }
        return `read ${parsed.path}`;
      }
      if (call.name === "write") {
        if (typeof parsed.path !== "string") return "Error: write needs a path (string)";
        if (typeof parsed.content !== "string") return "Error: write needs content (string)";
        if (parsed.path.startsWith("file://")) return `Error: write path must be a work-tree file path, not a URI (${parsed.path})`;
        return `wrote ${parsed.content.length} bytes to ${parsed.path}`;
      }
      return "ok";
    },
  };
  return { tools, executed };
}

test("[AC-1] learns unique key, enum, and path-form shape errors only on matching rejection with evidence", async () => {
  const mod = await loadArgRepairs();
  expect(mod).not.toBeNull();

  const table = new mod.MemoryRepairStore({ agent: "finn", catalogId: "work-tools" });
  const { tools } = makeFakeTools();
  const wrapped = mod.wrapToolsWithArgRepairs(tools, {
    store: table,
    workId: "w-ac1",
    workTree: "/work/tree",
  });

  // 1. Key shape error: camelCase oldString -> old_string
  const r1 = await wrapped.execute({
    id: "c1",
    name: "edit",
    arguments: JSON.stringify({ path: "src/a.ts", oldString: "foo", new_string: "bar" }),
  });
  expect(r1).toContain("Error:");

  // 2. Enum shape error: hyphenated "open-pr" -> "open_pr"
  const r2 = await wrapped.execute({
    id: "c2",
    name: "publish",
    arguments: JSON.stringify({ action: "open-pr", title: "T", body: "Closes #1" }),
  });
  expect(r2).toContain("Error:");

  // 3. Path-form shape errors: relative file:// and in-tree file:///work/tree/
  const r3 = await wrapped.execute({
    id: "c3",
    name: "read",
    arguments: JSON.stringify({ path: "file://src/a.ts" }),
  });
  expect(r3).toContain("Error:");
  const r4 = await wrapped.execute({
    id: "c4",
    name: "read",
    arguments: JSON.stringify({ path: "file:///work/tree/src/a.ts" }),
  });
  expect(r4).toContain("Error:");
  // Out-of-tree file:///etc/passwd must NOT be learned as a path-form repair.
  const r5 = await wrapped.execute({
    id: "c5",
    name: "read",
    arguments: JSON.stringify({ path: "file:///etc/passwd" }),
  });
  expect(r5).toContain("Error:");

  const entries = table.list();
  expect(entries).toHaveLength(4);
  expect(entries.find((e: any) => e.tool === "edit" && e.kind === "key")).toMatchObject({
    spilled: "oldString",
    declared: "old_string",
    disabled: false,
    evidence: { workId: "w-ac1" },
  });
  expect(entries.find((e: any) => e.tool === "publish" && e.kind === "enum")).toMatchObject({
    field: "action",
    spilled: "open-pr",
    declared: "open_pr",
  });
  expect(entries.find((e: any) => e.tool === "read" && e.spilled === "file://")).toMatchObject({
    field: "path",
    spilled: "file://",
    declared: "",
  });
  expect(entries.find((e: any) => e.tool === "read" && e.spilled === "file:///work/tree/")).toMatchObject({
    field: "path",
    spilled: "file:///work/tree/",
    declared: "",
  });
  // Free-text, semantic mentioning candidate, ENOENT with file://, and mismatched-field/value templates must learn nothing.
  const errs = await loadToolErrors();
  expect(errs).not.toBeNull();
  const unrelatedStore = new mod.MemoryRepairStore({ agent: "finn", catalogId: "work-tools" });
  const { tools: unrelatedTools } = makeFakeTools({
    onExecute: (call) => {
      if (call.name === "edit") return "Error: old_string failed validation because workspace lock is missing";
      if (call.name === "publish") return errs.formatUnknownPublishAction("different-value");
      if (call.name === "write") return errs.WORK_KEY_ERRORS.writeContent;
      if (call.id === "u4") return "Error: head: ./file://src/a.ts: No such file or directory\n[exit code 1]";
      if (call.id === "u5") return "Error: ENOENT: no such file or directory, open 'file://src/a.ts'";
      return errs.formatInvalidPathForm("read", "file://src/other.ts");
    },
  });
  const wrappedUnrelated = mod.wrapToolsWithArgRepairs(unrelatedTools, { store: unrelatedStore, workTree: "/work/tree" });
  await wrappedUnrelated.execute({ id: "u1", name: "edit", arguments: JSON.stringify({ path: "src/a.ts", oldString: "a", new_string: "b" }) });
  await wrappedUnrelated.execute({ id: "u2", name: "publish", arguments: JSON.stringify({ action: "open-pr" }) });
  await wrappedUnrelated.execute({ id: "u3", name: "write", arguments: JSON.stringify({ Path: "src/a.ts", content: "hi" }) });
  await wrappedUnrelated.execute({ id: "u4", name: "read", arguments: JSON.stringify({ path: "file://src/a.ts" }) });
  await wrappedUnrelated.execute({ id: "u5", name: "read", arguments: JSON.stringify({ path: "file://src/a.ts" }) });
  await wrappedUnrelated.execute({ id: "u6", name: "read", arguments: JSON.stringify({ path: "file://src/a.ts" }) });
  expect(unrelatedStore.list()).toHaveLength(0);

  // Finding A: mixed-defect call (another required arg has wrong type/empty, or spilled value has wrong type) must learn nothing.
  const mixedStore = new mod.MemoryRepairStore({ agent: "finn", catalogId: "work-tools" });
  const { tools: mixedTools } = makeFakeTools();
  const wrappedMixed = mod.wrapToolsWithArgRepairs(mixedTools, { store: mixedStore, workTree: "/work/tree" });
  await wrappedMixed.execute({ id: "m1", name: "edit", arguments: JSON.stringify({ path: 123, oldString: "a", new_string: "b" }) });
  await wrappedMixed.execute({ id: "m2", name: "edit", arguments: JSON.stringify({ path: "", oldString: "a", new_string: "b" }) });
  await wrappedMixed.execute({ id: "m3", name: "edit", arguments: JSON.stringify({ path: "src/a.ts", oldString: 123, new_string: "b" }) });
  expect(mixedStore.list()).toHaveLength(0);

  // Finding C: trusted validation rejection echoing a filename containing "ENOENT" still learns; genuine ENOENT execution error does not.
  const enoentNameStore = new mod.MemoryRepairStore({ agent: "finn", catalogId: "work-tools" });
  const { tools: enoentValTools } = makeFakeTools();
  const wrappedEnoentVal = mod.wrapToolsWithArgRepairs(enoentValTools, { store: enoentNameStore, workTree: "/work/tree" });
  await wrappedEnoentVal.execute({ id: "e1", name: "read", arguments: JSON.stringify({ path: "file://ENOENT.txt" }) });
  expect(enoentNameStore.list()).toHaveLength(1);
  expect(enoentNameStore.list()[0]?.spilled).toBe("file://");
  expect(wrappedEnoentVal.snapshotMetrics().semanticExcluded).toBe(0);

  const enoentExecStore = new mod.MemoryRepairStore({ agent: "finn", catalogId: "work-tools" });
  const { tools: enoentExecTools } = makeFakeTools({
    onExecute: () => "Error: ENOENT: no such file or directory, open 'file://ENOENT.txt'",
  });
  const wrappedEnoentExec = mod.wrapToolsWithArgRepairs(enoentExecTools, { store: enoentExecStore, workTree: "/work/tree" });
  await wrappedEnoentExec.execute({ id: "e2", name: "read", arguments: JSON.stringify({ path: "file://ENOENT.txt" }) });
  expect(enoentExecStore.list()).toHaveLength(0);
  expect(wrappedEnoentExec.snapshotMetrics().semanticExcluded).toBe(1);

  // Tool definitions must remain completely untouched.
  expect(wrapped.definitions).toEqual(tools.definitions);
});

test("[AC-2] applies unambiguous repair once silently, logs work event and metrics, and drives repeated fingerprints to zero", async () => {
  const mod = await loadArgRepairs();
  expect(mod).not.toBeNull();

  const dir = mkdtempSync(join(tmpdir(), "arg-repairs-ac2-"));
  const workStore = WorkStore.open(join(dir, "work.db"), { rootBase: join(dir, "roots") });
  try {
    const { work } = workStore.createWork({
      repo: "rfcclub/anima",
      issue: 277,
      approvedDigest: "a".repeat(12),
      config: loadWorkConfig({ author: "finn" }),
    });
    const table = new mod.MemoryRepairStore({ agent: "finn", catalogId: "work-tools" });
    const { tools, executed } = makeFakeTools();
    const wrapped = mod.wrapToolsWithArgRepairs(tools, {
      store: table,
      workId: work.workId,
      workTree: "/work/tree",
      onRepair: (detail: Record<string, unknown>) => workStore.appendEvent(work.workId, "tool-arg-repair", detail),
      onSummary: (detail: Record<string, unknown>) => workStore.appendEvent(work.workId, "tool-arg-repair-summary", detail),
    });

    // First miss: rejected and learned.
    const first = await wrapped.execute({
      id: "c1",
      name: "publish",
      arguments: JSON.stringify({ action: "OPEN-PR", title: "T", body: "Closes #277" }),
    });
    expect(first).toContain("Error:");

    // Recurrence: repaired silently in one call; model receives only the repaired result.
    const second = await wrapped.execute({
      id: "c2",
      name: "publish",
      arguments: JSON.stringify({ action: "OPEN-PR", title: "T", body: "Closes #277" }),
    });
    expect(second).toBe("published open_pr");
    expect(second).not.toContain("repair");
    expect(executed).toHaveLength(2);
    expect(executed[1]?.args.action).toBe("open_pr");

    // Work event recorded with observable metrics showing repeated un-repaired fingerprints at 0.
    const events = workStore.listEvents(work.workId).filter((e) => e.kind === "tool-arg-repair");
    expect(events).toHaveLength(1);
    expect(events[0]?.detail).toMatchObject({
      tool: "publish",
      kind: "enum",
      spilled: "OPEN-PR",
      declared: "open_pr",
      metrics: { repeatedFingerprints: 0, applied: 1, learned: 1 },
    });

    // Observable summary event and formatted report line.
    wrapped.flushSummary();
    const summaries = workStore.listEvents(work.workId).filter((e) => e.kind === "tool-arg-repair-summary");
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.detail).toMatchObject({ repeatedFingerprints: 0, applied: 1, learned: 1 });
    expect(mod.formatRepairMetrics(wrapped.snapshotMetrics())).toContain("repeated_fingerprints=0");
  } finally {
    workStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("[AC-3] refuses ambiguous or fuzzy-only key and enum candidates without learning or applying", async () => {
  const mod = await loadArgRepairs();
  expect(mod).not.toBeNull();

  const ambiguousDefs: ProviderToolDefinition[] = [
    {
      name: "dual",
      description: "Tool with colliding normalized keys and close enums.",
      parameters: {
        type: "object",
        properties: {
          foo_bar: { type: "string" },
          fooBar: { type: "string" },
          mode: { type: "string", enum: ["run", "ran", "push"] },
        },
        required: ["foo_bar", "fooBar", "mode"],
      },
    },
  ];
  const table = new mod.MemoryRepairStore({ agent: "finn", catalogId: "work-tools" });
  const { tools } = makeFakeTools({
    defs: ambiguousDefs,
    onExecute: () => "Error: invalid arguments for dual: missing required key or invalid mode",
  });
  const wrapped = mod.wrapToolsWithArgRepairs(tools, { store: table, workTree: "/work/tree" });

  // Ambiguous key: "FOO-BAR" normalizes to both foo_bar and fooBar -> refuse.
  await wrapped.execute({
    id: "a1",
    name: "dual",
    arguments: JSON.stringify({ "FOO-BAR": "x", mode: "run" }),
  });

  // Fuzzy-only enum (Levenshtein=1, NOT case/separator normalization): "pusx" vs "push" -> refuse in v1!
  await wrapped.execute({
    id: "a2",
    name: "dual",
    arguments: JSON.stringify({ foo_bar: "a", fooBar: "b", mode: "pusx" }),
  });

  // Fuzzy-only key (Levenshtein=1): "mod" vs "mode" -> refuse in v1!
  await wrapped.execute({
    id: "a3",
    name: "dual",
    arguments: JSON.stringify({ foo_bar: "a", fooBar: "b", mod: "run" }),
  });

  expect(table.list()).toHaveLength(0);
  expect(wrapped.snapshotMetrics().ambiguousRefused).toBeGreaterThanOrEqual(1);
});

test("[AC-4] excludes semantic failures from learning even when an extra unknown key is present", async () => {
  const mod = await loadArgRepairs();
  expect(mod).not.toBeNull();

  const table = new mod.MemoryRepairStore({ agent: "finn", catalogId: "work-tools" });
  const { tools } = makeFakeTools({
    onExecute: (call, parsed) => {
      if (call.name === "bash") return "tsc error\n[exit code 1]";
      if (call.name === "edit") return `Error: old_string not found in ${String(parsed.path)}`;
      if (call.name === "read") return `Error: ENOENT: no such file or directory, open '${String(parsed.path)}'`;
      return "Error: policy violation (secrets-path): denied";
    },
  });
  const wrapped = mod.wrapToolsWithArgRepairs(tools, { store: table, workTree: "/work/tree" });

  // Non-zero bash exit
  await wrapped.execute({ id: "s1", name: "bash", arguments: JSON.stringify({ command: "false" }) });
  // Edit old_string not found
  await wrapped.execute({
    id: "s2",
    name: "edit",
    arguments: JSON.stringify({ path: "src/a.ts", old_string: "nope", new_string: "x" }),
  });
  // Semantic ENOENT even when an extra near-miss unknown key ("Path") is also present!
  await wrapped.execute({
    id: "s3",
    name: "read",
    arguments: JSON.stringify({ path: "src/missing.ts", Path: "src/missing.ts" }),
  });
  // Policy violation even with near-miss enum
  await wrapped.execute({
    id: "s4",
    name: "publish",
    arguments: JSON.stringify({ action: "open-pr" }),
  });

  expect(table.list()).toHaveLength(0);
  expect(wrapped.snapshotMetrics().semanticExcluded).toBeGreaterThanOrEqual(3);

  // Valid command printing "[exit code 0]" must NOT bump semanticExcluded (plain LoopHostTools).
  const okZeroStore = new mod.MemoryRepairStore({ agent: "finn", catalogId: "work-tools" });
  const { tools: okZeroTools } = makeFakeTools({ onExecute: () => "done\n[exit code 0]" });
  const wrappedOkZero = mod.wrapToolsWithArgRepairs(okZeroTools, { store: okZeroStore, workTree: "/work/tree" });
  await wrappedOkZero.execute({ id: "s5", name: "bash", arguments: JSON.stringify({ command: "echo '[exit code 0]'" }) });
  expect(wrappedOkZero.snapshotMetrics().semanticExcluded).toBe(0);

  // When executeWithOutcome reports ok:true, skip semantic text scanning even if stdout contains error-like text.
  const oobOkStore = new mod.MemoryRepairStore({ agent: "finn", catalogId: "work-tools" });
  const oobOkTools = {
    definitions: SAMPLE_DEFS,
    async execute(call: ProviderToolCall) { return (await this.executeWithOutcome(call)).text; },
    async executeWithOutcome(_call: ProviderToolCall) { return { text: "log: ENOENT TypeError [exit code 3]", ok: true }; },
  };
  const wrappedOobOk = mod.wrapToolsWithArgRepairs(oobOkTools, { store: oobOkStore, workTree: "/work/tree" });
  await wrappedOobOk.execute({ id: "s6", name: "bash", arguments: JSON.stringify({ command: "grep ENOENT app.log" }) });
  expect(wrappedOobOk.snapshotMetrics().semanticExcluded).toBe(0);
});

test("[AC-5] invalidates stored repairs when tool schema digest changes", async () => {
  const mod = await loadArgRepairs();
  expect(mod).not.toBeNull();

  const table = new mod.MemoryRepairStore({ agent: "finn", catalogId: "work-tools" });
  const { tools: toolsV1 } = makeFakeTools();
  const wrappedV1 = mod.wrapToolsWithArgRepairs(toolsV1, { store: table, workTree: "/work/tree" });

  // Learn enum repair on v1 schema
  await wrappedV1.execute({
    id: "v1-1",
    name: "publish",
    arguments: JSON.stringify({ action: "open-pr", title: "T", body: "Closes #1" }),
  });
  expect(table.list()).toHaveLength(1);

  // Schema changes (new enum value added) -> digest changes -> stale repair dropped and NOT applied.
  const defsV2 = SAMPLE_DEFS.map((d) =>
    d.name === "publish"
      ? {
          ...d,
          parameters: {
            ...d.parameters,
            properties: {
              ...(d.parameters as any).properties,
              action: { type: "string", enum: ["push", "open_pr", "update_pr"] },
            },
          },
        }
      : d,
  );
  const { tools: toolsV2, executed: execV2 } = makeFakeTools({ defs: defsV2 });
  const wrappedV2 = mod.wrapToolsWithArgRepairs(toolsV2, { store: table, workTree: "/work/tree" });

  // First call on v2 schema must NOT use the stale v1 entry (it fails with original arg, then re-learns under v2 digest).
  const res = await wrappedV2.execute({
    id: "v2-1",
    name: "publish",
    arguments: JSON.stringify({ action: "open-pr", title: "T", body: "Closes #1" }),
  });
  expect(res).toContain("Error:");
  expect(execV2[0]?.args.action).toBe("open-pr");
  // Stale v1 digest entry was purged; only the newly learned v2 digest entry remains.
  expect(table.list()).toHaveLength(1);
  expect(table.list()[0]?.schemaDigest).toBe(mod.toolSchemaDigest(defsV2.find((d) => d.name === "publish")!));
});

test("[AC-6] repaired calls still pass through existing sandbox and policy gates", async () => {
  const mod = await loadArgRepairs();
  expect(mod).not.toBeNull();

  const table = new mod.MemoryRepairStore({ agent: "finn", catalogId: "work-tools" });
  const { tools, executed } = makeFakeTools({
    onExecute: (_call, parsed) => {
      if (typeof parsed.path !== "string") return "Error: read needs a path (string)";
      if (parsed.path.startsWith("file://")) return `Error: read path must be a work-tree file path, not a URI (${parsed.path})`;
      if (parsed.path.includes(".env") || parsed.path.startsWith("..")) {
        return "Error: policy violation (secrets-path): denied";
      }
      return `read ${parsed.path}`;
    },
  });
  const wrapped = mod.wrapToolsWithArgRepairs(tools, { store: table, workTree: "/work/tree" });

  // Learn key rename Path -> path on a safe path.
  await wrapped.execute({ id: "p1", name: "read", arguments: JSON.stringify({ Path: "src/ok.ts" }) });
  expect(table.list()).toHaveLength(1);

  // Recurrence with a forbidden secrets path: repair renames Path -> path, policy gate refuses it, and hits stay 0.
  const denied = await wrapped.execute({ id: "p2", name: "read", arguments: JSON.stringify({ Path: "../.env" }) });
  expect(denied).toContain("policy violation");
  expect(table.list()[0]?.hits).toBe(0);
  // Succeeding repaired call increments hits.
  expect(await wrapped.execute({ id: "p3", name: "read", arguments: JSON.stringify({ Path: "src/ok.ts" }) })).toBe("read src/ok.ts");
  expect(table.list()[0]?.hits).toBe(1);

  // Learn relative file:// repair, then verify out-of-tree file:///etc/x is NOT repaired.
  await wrapped.execute({ id: "p4", name: "read", arguments: JSON.stringify({ path: "file://src/ok.ts" }) });
  expect(await wrapped.execute({ id: "p5", name: "read", arguments: JSON.stringify({ path: "file://src/ok.ts" }) })).toBe("read src/ok.ts");
  const outOfTree = await wrapped.execute({ id: "p6", name: "read", arguments: JSON.stringify({ path: "file:///etc/x" }) });
  expect(outOfTree).toContain("Error:");
  expect(executed[executed.length - 1]?.args.path).toBe("file:///etc/x");

  // Finding B: repaired bash calls ending in [exit code N], [timed out ...], or [aborted: ...] are not counted as success.
  const bashStore = new mod.MemoryRepairStore({ agent: "finn", catalogId: "work-tools" });
  const bashEvents: Array<Record<string, unknown>> = [];
  const bashResults = [
    "Error: bash needs a command (string)",
    "tsc failed\n[exit code 3]",
    "\n[timed out after 10s and stopped]",
    "\n[aborted: stopped by the host]",
    "ok\n",
  ];
  let bi = 0;
  const { tools: bashTools } = makeFakeTools({ onExecute: () => bashResults[bi++]! });
  const wrappedBash = mod.wrapToolsWithArgRepairs(bashTools, {
    store: bashStore, workTree: "/work/tree", onRepair: (d: Record<string, unknown>) => bashEvents.push(d),
  });
  await wrappedBash.execute({ id: "b0", name: "bash", arguments: JSON.stringify({ Command: "echo hi" }) });
  expect(bashStore.list()).toHaveLength(1);
  expect(await wrappedBash.execute({ id: "b1", name: "bash", arguments: JSON.stringify({ Command: "exit 3" }) })).toBe("tsc failed\n[exit code 3]");
  expect(await wrappedBash.execute({ id: "b2", name: "bash", arguments: JSON.stringify({ Command: "sleep 99" }) })).toBe("\n[timed out after 10s and stopped]");
  expect(await wrappedBash.execute({ id: "b3", name: "bash", arguments: JSON.stringify({ Command: "sleep 99" }) })).toBe("\n[aborted: stopped by the host]");
  expect(bashStore.list()[0]?.hits).toBe(0);
  expect(wrappedBash.snapshotMetrics().applied).toBe(0);
  expect(bashEvents.map((e) => e.succeeded)).toEqual([false, false, false]);
  expect(await wrappedBash.execute({ id: "b4", name: "bash", arguments: JSON.stringify({ Command: "echo ok" }) })).toBe("ok\n");
  expect(bashStore.list()[0]?.hits).toBe(1);
  expect(wrappedBash.snapshotMetrics().applied).toBe(1);
  expect(bashEvents[3]?.succeeded).toBe(true);

  // Out-of-band outcome overrides stdout marker text in both directions (A: failed with trailing notice; B: exit-0 printing "[exit code 3]").
  const oobStore = new mod.MemoryRepairStore({ agent: "finn", catalogId: "work-tools" });
  const oobEvents: Array<Record<string, unknown>> = [];
  const oobOutcomes = [
    { text: "Error: bash needs a command (string)", ok: false },
    { text: "fail\n[exit code 3]\nextra notice", ok: false },
    { text: "[exit code 3]\n", ok: true },
  ];
  let oi = 0;
  const oobTools = {
    definitions: SAMPLE_DEFS,
    async execute(call: ProviderToolCall) { return (await this.executeWithOutcome(call)).text; },
    async executeWithOutcome(_call: ProviderToolCall) { return oobOutcomes[oi++]!; },
  };
  const wrappedOob = mod.wrapToolsWithArgRepairs(oobTools, {
    store: oobStore, workTree: "/work/tree", onRepair: (d: Record<string, unknown>) => oobEvents.push(d),
  });
  await wrappedOob.execute({ id: "o0", name: "bash", arguments: JSON.stringify({ Command: "echo init" }) });
  expect(await wrappedOob.execute({ id: "o1", name: "bash", arguments: JSON.stringify({ Command: "fail" }) })).toBe("fail\n[exit code 3]\nextra notice");
  expect(oobStore.list()[0]?.hits).toBe(0);
  expect(wrappedOob.snapshotMetrics().applied).toBe(0);
  expect(await wrappedOob.execute({ id: "o2", name: "bash", arguments: JSON.stringify({ Command: "printf '[exit code 3]\\n'" }) })).toBe("[exit code 3]\n");
  expect(oobStore.list()[0]?.hits).toBe(1);
  expect(wrappedOob.snapshotMetrics().applied).toBe(1);
  expect(oobEvents.map((e) => e.succeeded)).toEqual([false, true]);

  // Saved row with matching identity + current digest but a different still-valid target ("push" instead of "open_pr")
  // removes ONLY that bad entry from FileRepairStore without quarantining the whole file or disrupting other entries.
  const tdir = mkdtempSync(join(tmpdir(), "arg-repairs-ac6-"));
  try {
    const tamperStore = new mod.FileRepairStore({ baseDir: tdir, agent: "finn", catalogId: "tamper-target" });
    mkdirSync(join(tdir, "finn"), { recursive: true });
    const pubDigest = mod.toolSchemaDigest(SAMPLE_DEFS.find((d) => d.name === "publish")!);
    const readDigest = mod.toolSchemaDigest(SAMPLE_DEFS.find((d) => d.name === "read")!);
    const editDigest = mod.toolSchemaDigest(SAMPLE_DEFS.find((d) => d.name === "edit")!);
    writeFileSync(tamperStore.filePath, JSON.stringify({
      version: 1, agent: "finn", catalogId: "tamper-target", maxEntries: 10,
      entries: [
        {
          id: "rep-tamper", tool: "publish", schemaDigest: pubDigest, kind: "enum", field: "action",
          spilled: "open-pr", declared: "push", disabled: false, hits: 0,
          evidence: { fingerprint: "fp-tamper", errorKind: "invalid-enum-value", recordedAt: "2026-12-06T00:00:05Z" },
        },
        {
          id: "rep-keep-read", tool: "read", schemaDigest: readDigest, kind: "key", field: "path",
          spilled: "Path", declared: "path", disabled: false, hits: 1,
          evidence: { fingerprint: "fp-keep-read", errorKind: "missing-required-key", recordedAt: "2026-12-06T00:00:06Z" },
        },
        {
          id: "rep-keep-edit", tool: "edit", schemaDigest: editDigest, kind: "key", field: "old_string",
          spilled: "oldString", declared: "old_string", disabled: false, hits: 1,
          evidence: { fingerprint: "fp-keep-edit", errorKind: "missing-required-key", recordedAt: "2026-12-06T00:00:07Z" },
        },
      ],
    }));
    const { tools: tamperTools, executed: tamperExec } = makeFakeTools();
    const wrappedTamper = mod.wrapToolsWithArgRepairs(tamperTools, { store: tamperStore, workTree: "/work/tree" });
    const tamperRes = await wrappedTamper.execute({ id: "t-1", name: "publish", arguments: JSON.stringify({ action: "open-pr" }) });
    expect(tamperRes).toContain("unknown publish action");
    expect(tamperExec[0]?.args.action).toBe("open-pr");
    expect(readdirSync(join(tdir, "finn")).some((f) => f.includes(".corrupt-"))).toBe(false);
    const reloaded = new mod.FileRepairStore({ baseDir: tdir, agent: "finn", catalogId: "tamper-target" });
    expect(reloaded.list().map((e: any) => e.id).sort()).toEqual(["rep-keep-edit", "rep-keep-read"]);
    // Both remaining entries still apply cleanly.
    const rOk = await wrappedTamper.execute({ id: "t-2", name: "read", arguments: JSON.stringify({ Path: "README.md" }) });
    expect(rOk).toBe("read README.md");
    const eOk = await wrappedTamper.execute({ id: "t-3", name: "edit", arguments: JSON.stringify({ path: "a.ts", oldString: "a", new_string: "b" }) });
    expect(eOk).toBe("edited a.ts");
    expect((tamperStore as any).quarantine).toBeUndefined();
  } finally {
    rmSync(tdir, { recursive: true, force: true });
  }

  // Non-publish enum tools also learn and apply via canonical formatShapeRejection (classifyShapeDefect and matchesShapeRejection agree: neither limits enum repairs to publish).
  const enumStore = new mod.MemoryRepairStore({ agent: "finn", catalogId: "custom-enum" });
  const customEnumDef: ProviderToolDefinition = {
    name: "deploy",
    description: "Run deploy",
    parameters: { type: "object", properties: { mode: { type: "string", enum: ["dry_run", "apply"] } }, required: ["mode"] },
  };
  const enumExec: Array<Record<string, unknown>> = [];
  const customEnumTools = {
    definitions: [customEnumDef],
    async execute(call: ProviderToolCall) {
      const a = JSON.parse(call.arguments) as Record<string, unknown>;
      enumExec.push(a);
      if (a.mode !== "dry_run" && a.mode !== "apply") {
        return `Error: invalid enum for deploy.mode: ${JSON.stringify(String(a.mode))}`;
      }
      return `deploy:${a.mode}`;
    },
  };
  const wrappedEnum = mod.wrapToolsWithArgRepairs(customEnumTools, { store: enumStore, workTree: "/work/tree" });
  expect(await wrappedEnum.execute({ id: "ce-1", name: "deploy", arguments: JSON.stringify({ mode: "dry-run" }) })).toContain("invalid enum");
  expect(enumStore.list()).toHaveLength(1);
  expect(await wrappedEnum.execute({ id: "ce-2", name: "deploy", arguments: JSON.stringify({ mode: "dry-run" }) })).toBe("deploy:dry_run");
  expect(enumExec[1]?.mode).toBe("dry_run");
});

test("[AC-7] enforces version-1 format, size bounds, in-process merging, corrupt-file preservation, agent isolation, disable/delete controls, and off-by-default work profile", async () => {
  const mod = await loadArgRepairs();
  expect(mod).not.toBeNull();

  // Off by default in WorkConfig
  expect((loadWorkConfig({}) as any).silentToolRepairs).toBe(false);
  expect((loadWorkConfig({ silentToolRepairs: true } as any) as any).silentToolRepairs).toBe(true);

  const dir = mkdtempSync(join(tmpdir(), "arg-repairs-ac7-"));
  try {
    // Agent isolation + version-1 documented JSON format + bounded maxEntries
    const storeA = new mod.FileRepairStore({ baseDir: dir, agent: "finn", catalogId: "work-tools", maxEntries: 2 });
    const storeB = new mod.FileRepairStore({ baseDir: dir, agent: "pia", catalogId: "work-tools", maxEntries: 2 });
    const storeA2 = new mod.FileRepairStore({ baseDir: dir, agent: "finn", catalogId: "work-tools", maxEntries: 2 });

    const e1 = storeA.record({
      tool: "edit", schemaDigest: "d1", kind: "key", field: "old_string",
      spilled: "oldString", declared: "old_string",
      evidence: { fingerprint: "fp1", errorKind: "missing-required-key", recordedAt: "2026-12-06T00:00:00Z" },
    });
    // Second store instance in the same process adds a distinct entry sequentially -> sync read-modify-write keeps both.
    const e2 = storeA2.record({
      tool: "publish", schemaDigest: "d2", kind: "enum", field: "action",
      spilled: "open-pr", declared: "open_pr",
      evidence: { fingerprint: "fp2", errorKind: "invalid-enum", recordedAt: "2026-12-06T00:00:01Z" },
    });
    expect(storeA.list()).toHaveLength(2);
    expect(storeB.list()).toHaveLength(0);

    // Documented version-1 JSON format on disk
    const raw = JSON.parse(readFileSync(storeA.filePath, "utf8"));
    expect(raw.version).toBe(1);
    expect(raw.agent).toBe("finn");
    expect(raw.catalogId).toBe("work-tools");
    expect(Array.isArray(raw.entries)).toBe(true);

    // Size bound eviction (maxEntries: 2 -> adding 3rd evicts oldest)
    storeA.record({
      tool: "read", schemaDigest: "d3", kind: "path-form", field: "path",
      spilled: "file://", declared: "",
      evidence: { fingerprint: "fp3", errorKind: "path-form", recordedAt: "2026-12-06T00:00:02Z" },
    });
    expect(storeA.list()).toHaveLength(2);

    // Disable & delete operator controls
    expect(storeA.disable(e2.id)).toBe(true);
    expect(storeA.list().find((x: any) => x.id === e2.id)?.disabled).toBe(true);
    expect(storeA.remove(e2.id)).toBe(true);
    expect(storeA.list().find((x: any) => x.id === e2.id)).toBeUndefined();
    expect(e1.id).toBeTruthy();

    // Corrupt JSON and unknown-version files are quarantined rather than silently overwritten.
    const corruptStore = new mod.FileRepairStore({ baseDir: dir, agent: "finn", catalogId: "corrupt-cat" });
    writeFileSync(corruptStore.filePath, '{ "version": 1, broken');
    corruptStore.record({
      tool: "edit", schemaDigest: "d4", kind: "key", field: "old_string",
      spilled: "oldString", declared: "old_string",
      evidence: { fingerprint: "fp4", errorKind: "missing-required-key", recordedAt: "2026-12-06T00:00:03Z" },
    });
    const finnFiles = readdirSync(join(dir, "finn"));
    const corruptBackup = finnFiles.find((f) => /^corrupt-cat\.corrupt-\d+.*\.json$/.test(f));
    expect(corruptBackup).toBeTruthy();
    expect(readFileSync(join(dir, "finn", corruptBackup!), "utf8")).toBe('{ "version": 1, broken');

    const unknownVerStore = new mod.FileRepairStore({ baseDir: dir, agent: "finn", catalogId: "unknown-ver" });
    writeFileSync(unknownVerStore.filePath, JSON.stringify({ version: 99, entries: [] }));
    unknownVerStore.record({
      tool: "edit", schemaDigest: "d5", kind: "key", field: "old_string",
      spilled: "oldString", declared: "old_string",
      evidence: { fingerprint: "fp5", errorKind: "missing-required-key", recordedAt: "2026-12-06T00:00:04Z" },
    });
    const unknownBackup = readdirSync(join(dir, "finn")).find((f) => /^unknown-ver\.corrupt-\d+.*\.json$/.test(f));
    expect(unknownBackup).toBeTruthy();
    expect(JSON.parse(readFileSync(join(dir, "finn", unknownBackup!), "utf8")).version).toBe(99);

    // Header mismatch (agent/catalogId) and malformed row types are quarantined on read.
    const badHeaderStore = new mod.FileRepairStore({ baseDir: dir, agent: "finn", catalogId: "bad-header" });
    writeFileSync(badHeaderStore.filePath, JSON.stringify({ version: 1, agent: "other", catalogId: "bad-header", maxEntries: 10, entries: [] }));
    expect(badHeaderStore.list()).toHaveLength(0);
    expect(readdirSync(join(dir, "finn")).some((f) => /^bad-header\.corrupt-\d+.*\.json$/.test(f))).toBe(true);

    const badRowStore = new mod.FileRepairStore({ baseDir: dir, agent: "finn", catalogId: "bad-row" });
    writeFileSync(badRowStore.filePath, JSON.stringify({
      version: 1, agent: "finn", catalogId: "bad-row", maxEntries: 10,
      entries: [{ id: "rep-1", tool: "publish", schemaDigest: "d1", kind: "enum", field: "action", spilled: "open-pr", declared: "open_pr", disabled: false, hits: "bad", evidence: {} }],
    }));
    expect(badRowStore.list()).toHaveLength(0);
    expect(readdirSync(join(dir, "finn")).some((f) => /^bad-row\.corrupt-\d+.*\.json$/.test(f))).toBe(true);

    // Eviction protects the newly inserted entry in both MemoryRepairStore and FileRepairStore.
    const rec = (spilled: string, ts: string) => ({
      tool: "edit", schemaDigest: "d-ev", kind: "key" as const, field: "old_string",
      spilled, declared: "old_string",
      evidence: { fingerprint: `fp-${spilled}`, errorKind: "missing-required-key", recordedAt: ts },
    });
    const factories = [
      (tag: string, maxEntries: number) => new mod.MemoryRepairStore({ agent: "finn", catalogId: tag, maxEntries }),
      (tag: string, maxEntries: number) => new mod.FileRepairStore({ baseDir: dir, agent: "finn", catalogId: tag, maxEntries }),
    ];
    for (const make of factories) {
      // 1. Full store with all hits>0 learns a new entry and evicts only the lowest-hits old entry.
      const sFull = make("ev-full", 2);
      const a = sFull.record(rec("oldA", "2026-12-06T00:00:01Z"));
      const b = sFull.record(rec("oldB", "2026-12-06T00:00:02Z"));
      sFull.recordHit(a.id); sFull.recordHit(a.id);
      sFull.recordHit(b.id);
      const c = sFull.record(rec("oldC", "2026-12-06T00:00:03Z"));
      expect(sFull.list().map((e: any) => e.id).sort()).toEqual([a.id, c.id].sort());

      // 2. Equal hits among existing entries evicts the oldest recordedAt.
      const sTie = make("ev-tie", 2);
      const t1 = sTie.record(rec("tie1", "2026-12-06T00:00:01Z"));
      const t2 = sTie.record(rec("tie2", "2026-12-06T00:00:02Z"));
      sTie.recordHit(t1.id); sTie.recordHit(t2.id);
      const t3 = sTie.record(rec("tie3", "2026-12-06T00:00:03Z"));
      expect(sTie.list().map((e: any) => e.id).sort()).toEqual([t2.id, t3.id].sort());

      // 3. cap=1 keeps the newest entry even when the existing entry has hits>0.
      const sOne = make("ev-one", 1);
      const first = sOne.record(rec("one1", "2026-12-06T00:00:01Z"));
      sOne.recordHit(first.id); sOne.recordHit(first.id);
      const second = sOne.record(rec("one2", "2026-12-06T00:00:02Z"));
      expect(sOne.list().map((e: any) => e.id)).toEqual([second.id]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
