import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTool(name: string) {
  return {
    name,
    description: `Run ${name}`,
    parameters: { type: "object", properties: { target: { type: "string", description: "Target path" } }, required: ["target"] },
  };
}

function writePlugin(
  root: string,
  id: string,
  opts: {
    manifest?: Record<string, unknown> | string;
    entrypoint?: string;
    execBody?: string;
    execMode?: number;
    skipEntrypointFile?: boolean;
  } = {},
): string {
  const dir = join(root, id);
  const entry = opts.entrypoint ?? "bin/run.sh";
  mkdirSync(join(dir, "bin"), { recursive: true });
  if (!opts.skipEntrypointFile) {
    const entryPath = join(dir, entry);
    writeFileSync(entryPath, opts.execBody ?? "#!/bin/sh\necho ok\n", "utf8");
    chmodSync(entryPath, opts.execMode ?? 0o755);
  }
  const manifestObj = opts.manifest ?? {
    id,
    version: "1.0.0",
    entrypoint: entry,
    tools: [makeTool(`${id.replace(/[^a-z0-9]/g, "_")}_tool`)],
    capabilities: ["workTreeRead"],
  };
  writeFileSync(join(dir, "manifest.json"), typeof manifestObj === "string" ? manifestObj : JSON.stringify(manifestObj), "utf8");
  return dir;
}

async function importLoader(): Promise<typeof import("../../src/plugins/loader")> {
  let mod: typeof import("../../src/plugins/loader") | undefined;
  try { mod = await import("../../src/plugins/loader"); } catch { mod = undefined; }
  expect(mod).toBeDefined();
  return mod!;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

test("[AC-1] returns no-op on empty enabled list and loads valid plugin with canonical paths without executing it", async () => {
    const { loadEnabledPlugins } = await importLoader();
    const emptyLogs: unknown[] = [];
    const empty = loadEnabledPlugins({
      pluginsDir: join(tmpdir(), "non-existent-anima-plugins-dir-12345"),
      enabled: [],
      grantedCapabilities: [],
      log: (e) => emptyLogs.push(e),
    });
    expect(empty).toEqual({ loaded: [], skipped: [] });
    expect(emptyLogs).toEqual([]);

    const root = makeTempDir("anima-plug-ac1-");
    const marker = join(root, "executed-marker.txt");
    writePlugin(root, "hello-tool", {
      execBody: `#!/bin/sh\necho ran > "${marker}"\n`,
      manifest: {
        id: "hello-tool",
        version: "0.1.0",
        entrypoint: "bin/run.sh",
        tools: [makeTool("hello_check")],
        capabilities: ["workTreeRead", "tmpWrite"],
      },
    });
    writePlugin(root, "ignored-unenabled");

    const logs: unknown[] = [];
    const res = loadEnabledPlugins({
      pluginsDir: root,
      enabled: ["hello-tool"],
      grantedCapabilities: ["workTreeRead", "tmpWrite"],
      log: (e) => logs.push(e),
    });
    expect(res.skipped).toEqual([]);
    expect(logs).toEqual([]);
    expect(res.loaded.length).toBe(1);
    const plugin = res.loaded[0]!;
    expect(plugin.manifest.id).toBe("hello-tool");
    expect(plugin.manifest.tools[0]!.name).toBe("hello_check");
    expect(plugin.resolvedPluginDir).toBe(realpathSync(join(root, "hello-tool")));
    expect(plugin.resolvedEntrypoint).toBe(realpathSync(join(root, "hello-tool", "bin", "run.sh")));
    expect(plugin.resolvedEntrypoint.startsWith(plugin.resolvedPluginDir + sep)).toBe(true);
    expect(Object.getPrototypeOf(plugin.manifest)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(plugin.manifest.tools[0]!.parameters)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(plugin.manifest.tools[0]!.parameters.properties)).toBe(Object.prototype);
    expect(existsSync(marker)).toBe(false);
  });

  test("[AC-2] rejects oversized, symlink, malformed, unknown-key, bad-id, bad-tool, and network-capability manifests without leaking paths or raw content", async () => {
    const { loadEnabledPlugins } = await importLoader();
    const root = makeTempDir("anima-plug-ac2-");
    const outside = makeTempDir("anima-plug-ac2-out-");
    const validBase = (id: string) => ({
      id,
      version: "1.0.0",
      entrypoint: "bin/run.sh",
      tools: [makeTool("safe_tool")],
      capabilities: ["workTreeRead"],
    });

    writePlugin(root, "oversized", { manifest: `{"secret":"SECRET_TOKEN_OVER","pad":"${"a".repeat(17_000)}"}` });
    writePlugin(root, "sym-manifest");
    const extManifest = join(outside, "ext-manifest.json");
    writeFileSync(extManifest, JSON.stringify(validBase("sym-manifest")), "utf8");
    rmSync(join(root, "sym-manifest", "manifest.json"));
    symlinkSync(extManifest, join(root, "sym-manifest", "manifest.json"));
    writePlugin(root, "bad-json", { manifest: "{ SECRET_RAW_JSON_BODY" });
    writePlugin(root, "unknown-top", { manifest: { ...validBase("unknown-top"), extra: true } });
    writePlugin(root, "unknown-tool", {
      manifest: { ...validBase("unknown-tool"), tools: [{ ...makeTool("safe_tool"), extraKey: 1 }] },
    });
    writePlugin(root, "unknown-schema", {
      manifest: {
        ...validBase("unknown-schema"),
        tools: [{ name: "safe_tool", description: "ok", parameters: { type: "object", properties: {}, extraSchema: 1 } }],
      },
    });
    writePlugin(root, "mismatch-id", { manifest: { ...validBase("other-id") } });
    writePlugin(root, "bad-tool-name", { manifest: { ...validBase("bad-tool-name"), tools: [makeTool("Bad-Tool")] } });
    writePlugin(root, "net-cap", { manifest: { ...validBase("net-cap"), capabilities: ["network"] } });
    const rawPropManifest = (id: string, propName: string) =>
      `{"id":"${id}","version":"1.0.0","entrypoint":"bin/run.sh","tools":[{"name":"safe_tool","description":"ok","parameters":{"type":"object","properties":{"${propName}":{"type":"string"}}}}],"capabilities":["workTreeRead"]}`;
    writePlugin(root, "proto-prop", { manifest: rawPropManifest("proto-prop", "__proto__") });
    writePlugin(root, "ctor-prop", { manifest: rawPropManifest("ctor-prop", "constructor") });
    writePlugin(root, "prototype-prop", { manifest: rawPropManifest("prototype-prop", "prototype") });

    const enabled = [
      "oversized", "sym-manifest", "bad-json", "unknown-top", "unknown-tool", "unknown-schema",
      "mismatch-id", "bad-tool-name", "net-cap", "proto-prop", "ctor-prop", "prototype-prop", "../escape-id",
    ];
    const logs: Array<{ pluginId: string; reason: string; detail?: string }> = [];
    const res = loadEnabledPlugins({ pluginsDir: root, enabled, grantedCapabilities: ["workTreeRead"], log: (e) => logs.push(e) });

    expect(res.loaded).toEqual([]);
    expect(res.skipped.length).toBe(enabled.length);
    expect(logs.length).toBe(enabled.length);
    expect(logs.find((l) => l.pluginId === "oversized")?.reason).toBe("manifest-too-large");
    expect(logs.find((l) => l.pluginId === "sym-manifest")?.reason).toBe("manifest-symlink");
    expect(logs.find((l) => l.pluginId === "net-cap")?.detail).toBe("invalid-capability");
    for (const badId of ["proto-prop", "ctor-prop", "prototype-prop"]) {
      expect(logs.find((l) => l.pluginId === badId)).toEqual({ pluginId: badId, reason: "invalid-manifest", detail: "invalid-parameters" });
    }

    // Exact 16 KiB boundary: 16384 bytes loads; 16385 bytes is rejected as manifest-too-large.
    const exactBase = JSON.stringify(validBase("exact-16k"));
    const padExact = 16 * 1024 - Buffer.byteLength(exactBase, "utf8");
    writePlugin(root, "exact-16k", { manifest: exactBase + " ".repeat(padExact) });
    const overBase = JSON.stringify(validBase("over-16k"));
    const padOver = 16 * 1024 + 1 - Buffer.byteLength(overBase, "utf8");
    writePlugin(root, "over-16k", { manifest: overBase + " ".repeat(padOver) });
    const boundLogs: Array<{ pluginId: string; reason: string; detail?: string }> = [];
    const boundRes = loadEnabledPlugins({
      pluginsDir: root,
      enabled: ["exact-16k", "over-16k"],
      grantedCapabilities: ["workTreeRead"],
      log: (e) => boundLogs.push(e),
    });
    expect(boundRes.loaded.map((p) => p.manifest.id)).toEqual(["exact-16k"]);
    expect(boundRes.skipped).toEqual([{ pluginId: "over-16k", reason: "manifest-too-large" }]);
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain(root);
    expect(serialized).not.toContain(outside);
    expect(serialized).not.toContain("/");
    expect(serialized).not.toContain("SECRET_TOKEN_OVER");
    expect(serialized).not.toContain("SECRET_RAW_JSON_BODY");
    expect(serialized).not.toContain("escape-id");
  });

  test("[AC-3] skips ungranted capabilities, escaped entrypoints or plugin dirs, and non-executable entrypoints while valid siblings still load", async () => {
    const { loadEnabledPlugins } = await importLoader();
    const root = makeTempDir("anima-plug-ac3-");
    const outside = makeTempDir("anima-plug-ac3-out-");
    const outsideExec = join(outside, "outside.sh");
    writeFileSync(outsideExec, "#!/bin/sh\necho escaped\n", "utf8");
    chmodSync(outsideExec, 0o755);

    writePlugin(root, "ok-sibling");
    writePlugin(root, "needs-write", {
      manifest: {
        id: "needs-write",
        version: "1.0.0",
        entrypoint: "bin/run.sh",
        tools: [makeTool("write_tool")],
        capabilities: ["workTreeRead", "workTreeWrite"],
      },
    });
    writeFileSync(join(root, "outside-sibling.sh"), "#!/bin/sh\necho out\n", "utf8");
    chmodSync(join(root, "outside-sibling.sh"), 0o755);
    writePlugin(root, "traversal-entry", {
      skipEntrypointFile: true,
      manifest: {
        id: "traversal-entry",
        version: "1.0.0",
        entrypoint: "../outside-sibling.sh",
        tools: [makeTool("trav_tool")],
        capabilities: ["workTreeRead"],
      },
    });
    const symDir = writePlugin(root, "symlink-entry", { skipEntrypointFile: true });
    symlinkSync(outsideExec, join(symDir, "bin", "run.sh"));
    // Sibling-prefix escape: plugin "p" has symlink sub -> ../p_evil (startsWith(dirReal) without sep would miss this).
    const pEvilDir = join(root, "p_evil");
    mkdirSync(pEvilDir, { recursive: true });
    const pEvilExec = join(pEvilDir, "evil.sh");
    writeFileSync(pEvilExec, "#!/bin/sh\necho evil\n", "utf8");
    chmodSync(pEvilExec, 0o755);
    const pDir = writePlugin(root, "p", {
      skipEntrypointFile: true,
      manifest: { id: "p", version: "1.0.0", entrypoint: "sub/evil.sh", tools: [makeTool("p_tool")], capabilities: ["workTreeRead"] },
    });
    symlinkSync("../p_evil", join(pDir, "sub"));
    // Hardlinked entrypoint and hardlinked manifest from outside (nlink === 2).
    const hlEntryDir = writePlugin(root, "hardlink-entry", { skipEntrypointFile: true });
    linkSync(outsideExec, join(hlEntryDir, "bin", "run.sh"));
    const hlManDir = writePlugin(root, "hardlink-manifest");
    const extHlManifest = join(outside, "hl-manifest.json");
    writeFileSync(extHlManifest, JSON.stringify({
      id: "hardlink-manifest", version: "1.0.0", entrypoint: "bin/run.sh",
      tools: [makeTool("hl_man_tool")], capabilities: ["workTreeRead"],
    }), "utf8");
    rmSync(join(hlManDir, "manifest.json"));
    linkSync(extHlManifest, join(hlManDir, "manifest.json"));
    const extPluginDir = writePlugin(outside, "symlink-dir");
    symlinkSync(extPluginDir, join(root, "symlink-dir"));
    symlinkSync(join(root, "ok-sibling"), join(root, "alias-dir"));
    writePlugin(root, "non-exec", { execMode: 0o644 });

    const logs: Array<{ pluginId: string; reason: string; detail?: string }> = [];
    const res = loadEnabledPlugins({
      pluginsDir: root,
      enabled: [
        "ok-sibling", "needs-write", "traversal-entry", "symlink-entry", "p",
        "hardlink-entry", "hardlink-manifest", "symlink-dir", "alias-dir", "non-exec",
      ],
      grantedCapabilities: ["workTreeRead"],
      log: (e) => logs.push(e),
    });

    expect(res.loaded.map((p) => p.manifest.id)).toEqual(["ok-sibling"]);
    expect(res.skipped.map((s) => s.pluginId).sort()).toEqual([
      "alias-dir", "hardlink-entry", "hardlink-manifest", "needs-write", "non-exec",
      "p", "symlink-dir", "symlink-entry", "traversal-entry",
    ]);
    expect(logs.find((l) => l.pluginId === "needs-write")).toEqual({ pluginId: "needs-write", reason: "capability-not-granted", detail: "workTreeWrite" });
    expect(logs.find((l) => l.pluginId === "traversal-entry")).toEqual({ pluginId: "traversal-entry", reason: "invalid-manifest", detail: "invalid-entrypoint" });
    expect(logs.find((l) => l.pluginId === "symlink-entry")).toEqual({ pluginId: "symlink-entry", reason: "entrypoint-outside-plugin-dir" });
    expect(logs.find((l) => l.pluginId === "p")).toEqual({ pluginId: "p", reason: "entrypoint-outside-plugin-dir" });
    expect(logs.find((l) => l.pluginId === "hardlink-entry")).toEqual({ pluginId: "hardlink-entry", reason: "entrypoint-hardlinked" });
    expect(logs.find((l) => l.pluginId === "hardlink-manifest")).toEqual({ pluginId: "hardlink-manifest", reason: "manifest-hardlinked" });
    expect(logs.find((l) => l.pluginId === "symlink-dir")).toEqual({ pluginId: "symlink-dir", reason: "plugin-dir-outside-root" });
    expect(logs.find((l) => l.pluginId === "alias-dir")).toEqual({ pluginId: "alias-dir", reason: "plugin-dir-outside-root" });
    expect(logs.find((l) => l.pluginId === "non-exec")).toEqual({ pluginId: "non-exec", reason: "entrypoint-not-executable" });
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain(root);
    expect(serialized).not.toContain(outside);
    expect(serialized).not.toContain("/");

    // Throwing log sink must not abort loading or drop skipped records.
    const resilient = loadEnabledPlugins({
      pluginsDir: root,
      enabled: ["needs-write", "ok-sibling"],
      grantedCapabilities: ["workTreeRead"],
      log: () => { throw new Error("sink down"); },
    });
    expect(resilient.loaded.map((p) => p.manifest.id)).toEqual(["ok-sibling"]);
    expect(resilient.skipped).toEqual([{ pluginId: "needs-write", reason: "capability-not-granted", detail: "workTreeWrite" }]);
  });

  test("[AC-4] skips plugins with reserved built-in or duplicate tool names while keeping valid plugins loaded", async () => {
    const { loadEnabledPlugins } = await importLoader();
    const root = makeTempDir("anima-plug-ac4-");
    const withTools = (id: string, names: string[]) =>
      writePlugin(root, id, {
        manifest: { id, version: "1.0.0", entrypoint: "bin/run.sh", tools: names.map(makeTool), capabilities: ["workTreeRead"] },
      });

    withTools("first-ok", ["custom_scan"]);
    withTools("hits-builtin", ["bash"]);
    withTools("hits-codemap", ["code_map"]);
    withTools("hits-prev", ["custom_scan"]);
    withTools("dup-internal", ["dup_inner", "dup_inner"]);

    const logs: Array<{ pluginId: string; reason: string; detail?: string }> = [];
    const res = loadEnabledPlugins({
      pluginsDir: root,
      enabled: ["first-ok", "hits-builtin", "hits-codemap", "hits-prev", "dup-internal"],
      grantedCapabilities: ["workTreeRead"],
      log: (e) => logs.push(e),
    });

    expect(res.loaded.map((p) => p.manifest.id)).toEqual(["first-ok"]);
    expect(res.skipped.map((s) => s.pluginId).sort()).toEqual(["dup-internal", "hits-builtin", "hits-codemap", "hits-prev"]);
    expect(logs.find((l) => l.pluginId === "hits-builtin")).toEqual({ pluginId: "hits-builtin", reason: "tool-collision", detail: "bash" });
    expect(logs.find((l) => l.pluginId === "hits-codemap")).toEqual({ pluginId: "hits-codemap", reason: "tool-collision", detail: "code_map" });
    expect(logs.find((l) => l.pluginId === "hits-prev")).toEqual({ pluginId: "hits-prev", reason: "tool-collision", detail: "custom_scan" });

    // Caller-supplied reservedTools must EXTEND (never replace) DEFAULT_RESERVED_TOOLS.
    withTools("hits-custom-reserved", ["custom_reserved"]);
    withTools("ok-custom", ["other_ok"]);
    const extLogs: Array<{ pluginId: string; reason: string; detail?: string }> = [];
    const extRes = loadEnabledPlugins({
      pluginsDir: root,
      enabled: ["hits-builtin", "hits-custom-reserved", "ok-custom"],
      grantedCapabilities: ["workTreeRead"],
      reservedTools: new Set(["custom_reserved"]),
      log: (e) => extLogs.push(e),
    });
    expect(extRes.loaded.map((p) => p.manifest.id)).toEqual(["ok-custom"]);
    expect(extLogs).toEqual([
      { pluginId: "hits-builtin", reason: "tool-collision", detail: "bash" },
      { pluginId: "hits-custom-reserved", reason: "tool-collision", detail: "custom_reserved" },
    ]);
});

test("[AC-2b] independently enforces all three manifest size guards (parser UTF-8 byte cap, fstat pre-check, post-read bound)", async () => {
  const { MAX_MANIFEST_BYTES, parsePluginManifest } = await import("../../src/plugins/manifest");
  const { readBoundedManifest } = await importLoader();

  // 1. Parser guard (manifest.ts): exact 16384/16385 UTF-8 byte boundary with multi-byte chars
  //    (where JS UTF-16 .length <= MAX_MANIFEST_BYTES, so a UTF-16 length check would miss it).
  const baseObj = {
    id: "utf8-cap",
    version: "1.0.0",
    entrypoint: "bin/run.sh",
    tools: [makeTool("utf8_tool")],
    capabilities: ["workTreeRead"],
  };
  const prefix = JSON.stringify({ ...baseObj, tools: [{ ...makeTool("utf8_tool"), description: "\u00e9".repeat(100) }] });
  const prefixBytes = Buffer.byteLength(prefix, "utf8");
  expect(prefix.length).toBeLessThan(prefixBytes);

  const exactUtf8 = prefix + " ".repeat(MAX_MANIFEST_BYTES - prefixBytes);
  expect(Buffer.byteLength(exactUtf8, "utf8")).toBe(MAX_MANIFEST_BYTES);
  expect(exactUtf8.length).toBeLessThan(MAX_MANIFEST_BYTES);
  const exactParsed = parsePluginManifest(exactUtf8, "utf8-cap");
  expect(exactParsed.ok).toBe(true);

  const overUtf8 = prefix + " ".repeat(MAX_MANIFEST_BYTES + 1 - prefixBytes);
  expect(Buffer.byteLength(overUtf8, "utf8")).toBe(MAX_MANIFEST_BYTES + 1);
  expect(overUtf8.length).toBeLessThanOrEqual(MAX_MANIFEST_BYTES);
  expect(parsePluginManifest(overUtf8, "utf8-cap")).toEqual({ ok: false, code: "manifest-too-large" });

  // 2. Loader fstat pre-check: rejects oversized size before readSync is ever called.
  let fstatReadCalls = 0;
  const fstatRejected = readBoundedManifest(99, {
    fstatSync: () => ({ isFile: () => true, nlink: 1, size: MAX_MANIFEST_BYTES + 1 }),
    readSync: () => {
      fstatReadCalls += 1;
      throw new Error("readSync must not be called when fstat exceeds cap");
    },
  });
  expect(fstatRejected).toEqual({ ok: false, reason: "manifest-too-large" });
  expect(fstatReadCalls).toBe(0);

  // 3. Loader post-read bound: even if fstat reports under-cap size (file grew after fstat),
  //    readSync is bounded at MAX_MANIFEST_BYTES + 1 and returns manifest-too-large without reading further.
  const growingPayload = Buffer.alloc(MAX_MANIFEST_BYTES + 512, 0x20);
  let cursor = 0;
  const postReadRejected = readBoundedManifest(99, {
    fstatSync: () => ({ isFile: () => true, nlink: 1, size: 64 }),
    readSync: (_fd, buf, offset, length) => {
      const chunk = Math.min(4096, length, growingPayload.length - cursor);
      if (chunk <= 0) return 0;
      growingPayload.copy(buf, offset, cursor, cursor + chunk);
      cursor += chunk;
      return chunk;
    },
  });
  expect(postReadRejected).toEqual({ ok: false, reason: "manifest-too-large" });
  expect(cursor).toBe(MAX_MANIFEST_BYTES + 1);

  // Control: exact MAX_MANIFEST_BYTES across multiple short reads succeeds.
  const exactBuf = Buffer.from(exactUtf8, "utf8");
  let exactCursor = 0;
  const postReadOk = readBoundedManifest(99, {
    fstatSync: () => ({ isFile: () => true, nlink: 1, size: exactBuf.length }),
    readSync: (_fd, buf, offset, length) => {
      const chunk = Math.min(4096, length, exactBuf.length - exactCursor);
      if (chunk <= 0) return 0;
      exactBuf.copy(buf, offset, exactCursor, exactCursor + chunk);
      exactCursor += chunk;
      return chunk;
    },
  });
  expect(postReadOk).toEqual({ ok: true, text: exactUtf8 });
});
