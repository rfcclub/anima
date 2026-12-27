import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createGithubMcp, serveLines, type OptInAction } from "../../src/tools/github-mcp";

const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();

interface Harness {
  server: ReturnType<typeof createGithubMcp>;
  posts: string[];
  logs: Array<Record<string, unknown>>;
  gitCalls: string[][];
}

function harness(agent = "cleo", fetchOverride?: typeof fetch, extra: { allow?: OptInAction[]; allowedRoots?: string[] } = {}): Harness {
  const posts: string[] = [];
  const logs: Array<Record<string, unknown>> = [];
  const gitCalls: string[][] = [];
  const fetchFake = async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method === "GET" && url.endsWith("/installation")) return new Response(JSON.stringify({ id: 1 }));
    if (method === "POST" && url.endsWith("/access_tokens")) return new Response(JSON.stringify({ token: "t", expires_at: new Date(Date.now() + 3_600_000).toISOString() }));
    if (method === "GET" && url.includes("/comments")) return new Response("[]");
    if (method === "POST" && url.endsWith("/issues/7/comments")) { posts.push(String(init?.body)); return new Response(JSON.stringify({ html_url: "u" }), { status: 201 }); }
    return new Response("{}", { status: 404 });
  };
  const server = createGithubMcp({
    agent,
    ...extra,
    deps: {
      fetch: fetchOverride ?? (fetchFake as unknown as typeof fetch),
      readKeyPem: () => pem,
      now: () => Date.now(),
      appendLog: (line) => { logs.push(JSON.parse(line)); },
      runGit: async (args) => { gitCalls.push(args); return { code: 0, out: "" }; },
    },
  });
  return { server, posts, logs, gitCalls };
}

async function rpc(h: Harness, message: Record<string, unknown>): Promise<any> {
  const out = await h.server.handle(JSON.stringify({ jsonrpc: "2.0", ...message }));
  return out === null ? null : JSON.parse(out);
}

const call = (h: Harness, args: Record<string, unknown>, id = 1) => rpc(h, { id, method: "tools/call", params: { name: "anima_github", arguments: args } });

describe("github MCP server", () => {
  test("initialize answers with the tools capability and echoes the protocol version", async () => {
    const res = await rpc(harness(), { id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    expect(res.id).toBe(1);
    expect(res.result.protocolVersion).toBe("2025-03-26");
    expect(res.result.capabilities.tools).toBeDefined();
    expect(res.result.serverInfo.name).toBe("anima-github");
  });

  test("a notification gets no reply", async () => {
    expect(await rpc(harness(), { method: "notifications/initialized" })).toBeNull();
  });

  test("tools/list returns one anima_github tool that lists every supported action", async () => {
    const res = await rpc(harness(), { id: 2, method: "tools/list" });
    expect(res.result.tools).toHaveLength(1);
    const tool = res.result.tools[0];
    expect(tool.name).toBe("anima_github");
    expect(tool.inputSchema.type).toBe("object");
    expect(tool.inputSchema.properties.action.enum).toEqual(
      ["issue_create", "issue_comment", "pr_create", "pr_edit", "review", "review_threads", "review_reply", "review_resolve"],
    );
    expect(tool.inputSchema.properties.comment.type).toBe("integer");
    expect(tool.inputSchema.properties.dir).toBeUndefined();
    expect(tool.inputSchema.required).toEqual(["action"]);
  });

  test("tools/call runs the real tool: the comment is posted and the result is not an error", async () => {
    const h = harness();
    const res = await call(h, { action: "issue_comment", repo: "rfcclub/anima", issue: 7, body: "hello from an external harness" });
    expect(res.result.isError).toBe(false);
    expect(res.result.content[0].type).toBe("text");
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]).toContain("hello from an external harness");
    expect(h.logs.at(-1)).toMatchObject({ agent: "cleo", action: "issue_comment", ok: true });
  });

  test("a refusal from the tool comes back as an error result with the tool's own text", async () => {
    const res = await call(harness(), { action: "force_everything" });
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toStartWith("Error:");
    const forced = await call(harness(), { action: "issue_comment", repo: "rfcclub/anima", issue: 7, body: "x", force: true });
    expect(forced.result.isError).toBe(true);
    expect(forced.result.content[0].text).toContain("force not allowed");
  });

  test("the agent identity comes from the server, never from the arguments", async () => {
    const h = harness("cleo");
    await call(h, { action: "issue_comment", repo: "rfcclub/anima", issue: 7, body: "who am i", agent: "abel", agentName: "abel", slug: "abel-gotako" });
    expect(h.logs.at(-1)).toMatchObject({ agent: "cleo" });
  });

  test("push is not available: refused before any Git or GitHub call", async () => {
    const h = harness("cleo");
    const res = await call(h, { action: "push", repo: "rfcclub/anima", branch: "aria/x", dir: tmpdir() });
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toContain("not available through this server");
    expect(h.gitCalls).toHaveLength(0);
    expect(h.posts).toHaveLength(0);
  });

  test("an ordinary client cannot record an intent approval: refused, and no GitHub write happens", async () => {
    const h = harness("cleo");
    const res = await call(h, { action: "approve_intent", repo: "rfcclub/anima", issue: 7, body: "approved" });
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toContain("not available through this server");
    expect(h.posts).toHaveLength(0);
    expect(h.gitCalls).toHaveLength(0);
  });

  test("opt-in: the operator can offer push and approve_intent, and tools/list then lists them", async () => {
    const off = await rpc(harness(), { id: 2, method: "tools/list" });
    expect(off.result.tools[0].inputSchema.properties.action.enum).not.toContain("push");
    expect(off.result.tools[0].inputSchema.properties.action.enum).not.toContain("approve_intent");
    const on = await rpc(harness("cleo", undefined, { allow: ["push", "approve_intent"], allowedRoots: [tmpdir()] }), { id: 2, method: "tools/list" });
    expect(on.result.tools[0].inputSchema.properties.action.enum).toEqual(expect.arrayContaining(["push", "approve_intent"]));
    expect(on.result.tools[0].inputSchema.properties.dir).toBeDefined();
  });

  test("opt-in push: still refused with no roots or outside them, allowed inside", async () => {
    const root = mkdtempSync(join(tmpdir(), "mcp-root-"));
    const other = mkdtempSync(join(tmpdir(), "mcp-other-"));
    try {
      const noRoots = harness("cleo", undefined, { allow: ["push"] });
      const a = await call(noRoots, { action: "push", repo: "rfcclub/anima", branch: "aria/x", dir: root });
      expect(a.result.isError).toBe(true);
      expect(noRoots.gitCalls).toHaveLength(0);
      const h = harness("cleo", undefined, { allow: ["push"], allowedRoots: [root] });
      const outside = await call(h, { action: "push", repo: "rfcclub/anima", branch: "aria/x", dir: other });
      expect(outside.result.isError).toBe(true);
      expect(h.gitCalls).toHaveLength(0);
      const inside = await call(h, { action: "push", repo: "rfcclub/anima", branch: "aria/x", dir: root });
      expect(inside.result.isError).toBe(false);
      expect(h.gitCalls).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
    }
  });

  test("opt-in approve_intent: the vote is the reviewer's own comment, never an edit of the workflow's box", async () => {
    // The shared box belongs to Actions. A reviewer App may not be allowed to edit it, and a full-body update would
    // drop another reviewer's decision, so each reviewer records its own comment and the box stays display only
    // (rfcclub/anima#780 review).
    const posted: string[] = [];
    const fake = (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method === "GET" && url.endsWith("/installation")) return new Response(JSON.stringify({ id: 1 }));
      if (method === "POST" && url.endsWith("/access_tokens")) return new Response(JSON.stringify({ token: "t", expires_at: new Date(Date.now() + 3_600_000).toISOString() }));
      if (method === "GET" && url.endsWith("/issues/7")) return new Response(JSON.stringify({ title: "Intent", body: "BODY", user: { login: "someone-else" } }));
      if (method === "GET" && url.includes("/issues/7/comments")) return new Response(JSON.stringify([
        { id: 5, user: { login: "github-actions[bot]" }, body: "<!-- orca-approve -->\n- [ ] Approve" },
      ]));
      if (method === "POST" && url.endsWith("/issues/7/comments")) { posted.push(String(init?.body)); return new Response(JSON.stringify({ id: 9, html_url: "u" }), { status: 201 }); }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;
    const h = harness("cleo", fake, { allow: ["approve_intent"] });
    const res = await call(h, { action: "approve_intent", repo: "rfcclub/anima", issue: 7 });
    expect(res.result.isError).toBe(false);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain("<!-- anima-approval:");
    expect(posted[0]).not.toContain("- [x] Approve");
  });

  test("a failing GitHub call comes back as an error result and the server keeps answering", async () => {
    const boom = (async () => { throw new Error("network down"); }) as unknown as typeof fetch;
    const h = harness("cleo", boom);
    const res = await call(h, { action: "issue_comment", repo: "rfcclub/anima", issue: 7, body: "x" });
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text.startsWith("Error:")).toBe(true);
    const next = await rpc(h, { id: 9, method: "ping" });
    expect(next.result).toEqual({});
  });

  test("protocol errors: unknown tool, unknown method, bad JSON", async () => {
    const h = harness();
    const tool = await rpc(h, { id: 3, method: "tools/call", params: { name: "bash", arguments: {} } });
    expect(tool.error.code).toBe(-32602);
    const method = await rpc(h, { id: 4, method: "resources/list" });
    expect(method.error.code).toBe(-32601);
    const bad = JSON.parse((await h.server.handle("{not json"))!);
    expect(bad.error.code).toBe(-32700);
    expect(bad.id).toBeNull();
    expect(await rpc(h, { id: 5, method: "ping" })).toMatchObject({ id: 5, result: {} });
  });

  test("an agent with no registered App is refused when the server is created", () => {
    expect(() => createGithubMcp({ agent: "nobody-registered" })).toThrow(/no GitHub App registered for agent "nobody-registered"/);
  });

  test("serveLines frames newline-delimited messages across chunk boundaries and keeps replies in order", async () => {
    const h = harness();
    const first = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    const second = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const note = JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" });
    const payload = `${first}\n${note}\n${second}\n`;
    async function* chunks() {
      yield payload.slice(0, 10);
      yield payload.slice(10, payload.indexOf("tools/list"));
      yield payload.slice(payload.indexOf("tools/list"));
    }
    const lines: string[] = [];
    await serveLines(h.server, chunks(), (line) => lines.push(line));
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]).id).toBe(1);
    expect(JSON.parse(lines[1]).id).toBe(2);
  });
});
