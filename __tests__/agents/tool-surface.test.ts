import { describe, expect, test } from "bun:test";
import {
  ToolSurfaceStore, estimateSchemaTokens, replayTrace, serializeTool, shouldKeepDisabled, summarizeTurns,
  type ToolLike,
} from "../../src/agents/tool-surface";

const tool = (name: string, description: string, extra: Record<string, unknown> = {}): ToolLike =>
  ({ name, description, parameters: { type: "object", ...extra } });

const catalog = [
  tool("read_file", "open and read documents"),
  tool("write_file", "save text output"),
  tool("web_search", "search the web for pages"),
  tool("git_commit", "commit changes to git"),
  tool("activate_skill", "load a skill"),
];
const scope = { agent: "a", room: "r", session: "s" };
const names = (tools: readonly ToolLike[]) => tools.map((t) => t.name);

describe("tool surface", () => {
  test("identical successive turns serve the same bytes in sticky mode", () => {
    const store = new ToolSurfaceStore();
    const req = { mode: "sticky" as const, grants: () => catalog, intent: "read documents", required: ["activate_skill"] };
    const first = store.acquire(scope, req);
    const second = store.acquire(scope, req);
    expect(second.outcome).toBe("reused");
    expect(second.tools.map(serializeTool)).toEqual(first.tools.map(serializeTool));
    expect(names(first.tools)).toEqual(["activate_skill", "read_file"]);
  });

  test("a changed required set or limit reselects; an empty selection is not pinned", () => {
    const store = new ToolSurfaceStore();
    const base = { mode: "sticky" as const, grants: () => catalog, intent: "read documents" };
    store.acquire(scope, { ...base, required: [] });
    const added = store.acquire(scope, { ...base, required: ["activate_skill"] });
    expect(added.outcome).toBe("reselected");
    expect(names(added.tools)).toContain("activate_skill");
    expect(store.acquire(scope, { ...base, required: ["activate_skill"], limit: 0 }).outcome).toBe("reselected");
    const other = { agent: "a", room: "r", session: "empty" };
    expect(store.acquire(other, { ...base, intent: "zzz", required: [] }).tools).toEqual([]);
    expect(store.acquire(other, { ...base, intent: "read documents", required: [] }).outcome).toBe("selected");
  });

  test("changed intent keeps the pin; a task switch reselects; per-turn always reselects", () => {
    const store = new ToolSurfaceStore();
    const base = { grants: () => catalog, required: ["activate_skill"], taskId: "t1" };
    store.acquire(scope, { ...base, mode: "sticky", intent: "read documents" });
    expect(store.acquire(scope, { ...base, mode: "sticky", intent: "search the web" }).tools.map((t) => t.name)).toEqual(["activate_skill", "read_file"]);
    const switched = store.acquire(scope, { ...base, taskId: "t2", mode: "sticky", intent: "search the web" });
    expect(switched.outcome).toBe("reselected");
    expect(names(switched.tools)).toEqual(["activate_skill", "web_search"]);
    const perTurn = store.acquire(scope, { ...base, mode: "per-turn", intent: "commit to git" });
    expect(names(perTurn.tools)).toEqual(["activate_skill", "git_commit"]);
  });

  test("a missing tool expands within grants and a non-granted one is denied", () => {
    const store = new ToolSurfaceStore();
    const handle = store.acquire(scope, { mode: "sticky", grants: () => catalog, intent: "read documents", required: ["activate_skill"] });
    expect(handle.authorize("write_file")).toBe("expanded");
    expect(names(handle.tools)).toContain("write_file");
    expect(handle.authorize("rm_everything")).toBe("denied");
    const again = store.acquire(scope, { mode: "sticky", grants: () => catalog, intent: "read documents", required: ["activate_skill"] });
    expect(names(again.tools)).toContain("write_file");
    expect(again.outcome).toBe("reused");
  });

  test("same name with a changed schema invalidates the pin", () => {
    const store = new ToolSurfaceStore();
    let grants = catalog;
    const req = () => ({ mode: "sticky" as const, grants: () => grants, intent: "read documents" });
    store.acquire(scope, req());
    grants = catalog.map((t) => (t.name === "read_file" ? tool("read_file", "open and read documents", { required: ["path"] }) : t));
    const next = store.acquire(scope, req());
    expect(next.outcome).toBe("reselected");
    expect(next.tools.find((t) => t.name === "read_file")).toEqual(grants[0]);
  });

  test("mid-session revocation is refused even on a pin hit, and a cached handle cannot revive it", () => {
    const store = new ToolSurfaceStore();
    let grants = catalog;
    const handle = store.acquire(scope, { mode: "sticky", grants: () => grants, intent: "read documents" });
    expect(handle.authorize("read_file")).toBe("offered");
    grants = catalog.filter((t) => t.name !== "read_file");
    expect(handle.authorize("read_file")).toBe("denied");
    const next = store.acquire(scope, { mode: "sticky", grants: () => grants, intent: "read documents" });
    expect(names(next.tools)).not.toContain("read_file");
  });

  test("agents, rooms and sessions never share a pin", () => {
    const store = new ToolSurfaceStore();
    store.acquire(scope, { mode: "sticky", grants: () => catalog, intent: "read documents" });
    for (const other of [{ ...scope, agent: "b" }, { ...scope, room: "x" }, { ...scope, session: "y" }]) {
      const handle = store.acquire(other, { mode: "sticky", grants: () => catalog, intent: "search the web" });
      expect(handle.outcome).toBe("selected");
      expect(names(handle.tools)).toEqual(["web_search"]);
    }
  });

  test("concurrent agents with different grants keep separate surfaces", async () => {
    const store = new ToolSurfaceStore();
    const narrow = catalog.filter((t) => t.name !== "web_search");
    const [a, b] = await Promise.all([
      Promise.resolve().then(() => store.acquire({ ...scope, agent: "a" }, { mode: "sticky", grants: () => catalog, intent: "search the web" })),
      Promise.resolve().then(() => store.acquire({ ...scope, agent: "b" }, { mode: "sticky", grants: () => narrow, intent: "search the web" })),
    ]);
    expect(names(a.tools)).toEqual(["web_search"]);
    expect(names(b.tools)).toEqual([]);
    expect(b.authorize("web_search")).toBe("denied");
  });

  test("full mode offers the whole sorted catalog and refresh drops the pin", () => {
    const store = new ToolSurfaceStore();
    expect(names(store.acquire(scope, { mode: "full", grants: () => catalog, intent: "x" }).tools)).toEqual(
      ["activate_skill", "git_commit", "read_file", "web_search", "write_file"]);
    store.acquire(scope, { mode: "sticky", grants: () => catalog, intent: "read documents" });
    expect(store.acquire(scope, { mode: "sticky", grants: () => catalog, intent: "search the web", refresh: true }).outcome).toBe("reselected");
  });
});

describe("measurement", () => {
  const turns = [
    { intent: "read documents", taskId: "t" }, { intent: "save text", taskId: "t" },
    { intent: "search the web", taskId: "t" }, { intent: "commit to git", taskId: "t" },
  ];
  test("sticky changes the prefix less than per-turn and sends fewer schema tokens than full", () => {
    const full = replayTrace("full", catalog, turns);
    const perTurn = replayTrace("per-turn", catalog, turns);
    const sticky = replayTrace("sticky", catalog, turns);
    expect(full.misses).toBe(0);
    expect(perTurn.misses).toBeGreaterThan(sticky.misses);
    expect(sticky.estimatedSchemaTokens).toBeLessThan(full.estimatedSchemaTokens);
    expect(sticky.estimatedSchemaTokens).toBe(estimateSchemaTokens([catalog[0]]) * 4);
  });

  test("unexposed cache reads and cost stay null, not zero", () => {
    expect(summarizeTurns("sticky", [{ estimatedSchemaTokens: 10 }])).toMatchObject({ cacheReadTokens: null, costUsd: null });
  });

  test("selection stays disabled when it costs more or loses a required tool", () => {
    const base = summarizeTurns("full", [{ estimatedSchemaTokens: 10, costUsd: 1, taskSucceeded: true }]);
    expect(shouldKeepDisabled(base, summarizeTurns("sticky", [{ estimatedSchemaTokens: 5, costUsd: 2, taskSucceeded: true }]))).toBe(true);
    expect(shouldKeepDisabled(base, summarizeTurns("sticky", [{ estimatedSchemaTokens: 5, costUsd: 0.5, taskSucceeded: true, missingRequiredTools: 1 }]))).toBe(true);
    expect(shouldKeepDisabled(base, summarizeTurns("sticky", [{ estimatedSchemaTokens: 5, costUsd: 0.5, taskSucceeded: true }]))).toBe(false);
  });
});
