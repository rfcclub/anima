import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ghReader, parseJsonValues, spawnGh } from "../../src/mesh-jobs/github";
import { startMeshJobConsumer } from "../../src/mesh-jobs/start";

describe("ghReader", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "gh-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("reads the PR, diff, issue and reviews with gh and maps the fields", async () => {
    const calls: string[][] = [];
    const outputs: Record<string, string> = {
      "pr view": JSON.stringify({ headRefOid: "abc1234def", baseRefName: "master", state: "OPEN", mergedAt: null, title: "Queue", body: "closes #76", author: { login: "example-author" } }),
      "pr diff": "diff --git a/x b/x\n",
      "issue view": JSON.stringify({ title: "Intent", body: "BODY", labels: [{ name: "profile:steady" }, { name: "orca:approved" }] }),
      api: [
        JSON.stringify({ commitId: "abc1234def", body: "Reviewer: jade", submittedAt: "2026-10-14T01:02:00Z", url: "https://github.com/r/p/pull/80#pullrequestreview-1", authorType: "Bot" }),
        JSON.stringify({ commitId: "abc1234def", body: "", submittedAt: null, url: "https://github.com/r/p/pull/80#pullrequestreview-2" }),
        "",
      ].join("\n"),
    };
    const reader = ghReader(async (args) => {
      calls.push(args);
      return outputs[args[0] === "api" ? "api" : `${args[0]} ${args[1]}`]!;
    });

    expect(await reader.pullRequest("rfcclub/anima", 80)).toEqual({ headSha: "abc1234def", baseRef: "master", state: "open", merged: false, title: "Queue", body: "closes #76", author: "example-author" });
    expect(await reader.diff("rfcclub/anima", 80)).toBe("diff --git a/x b/x\n");
    expect(await reader.issue("rfcclub/anima", 76)).toEqual({ title: "Intent", body: "BODY", labels: ["profile:steady", "orca:approved"] });
    expect(await reader.reviews("rfcclub/anima", 80)).toEqual([
      { commitId: "abc1234def", body: "Reviewer: jade", submittedAt: "2026-10-14T01:02:00Z", url: "https://github.com/r/p/pull/80#pullrequestreview-1", authorType: "Bot" },
    ]);

    expect(calls[0]).toEqual(["pr", "view", "80", "--repo", "rfcclub/anima", "--json", "headRefOid,baseRefName,state,mergedAt,title,body,author"]);
    expect(calls[1]).toEqual(["pr", "diff", "80", "--repo", "rfcclub/anima"]);
    expect(calls[2]).toEqual(["issue", "view", "76", "--repo", "rfcclub/anima", "--json", "title,body,labels"]);
    expect(calls[3]!.slice(0, 3)).toEqual(["api", "repos/rfcclub/anima/pulls/80/reviews", "--paginate"]);
    expect(calls[3]![4]).toContain("authorType: .user.type");
  });

  test.each([
    { state: "CLOSED", mergedAt: null, expectedState: "closed", merged: false },
    { state: "MERGED", mergedAt: "2026-11-07T23:00:00Z", expectedState: "closed", merged: true },
  ])("maps PR lifecycle $state for the revision preflight", async ({ state, mergedAt, expectedState, merged }) => {
    const reader = ghReader(async () => JSON.stringify({
      headRefOid: "abc1234def", state, mergedAt, title: "Queue", body: "", author: { login: "author" },
    }));
    expect(await reader.pullRequest("rfcclub/anima", 80)).toMatchObject({ state: expectedState, merged });
  });

  test("an issue response without a labels array is refused, not read as unlabeled", async () => {
    const reader = ghReader(async (args) =>
      args[0] === "issue" ? JSON.stringify({ title: "Intent", body: "BODY" }) : "{}");
    await expect(reader.issue("rfcclub/anima", 76)).rejects.toThrow(/issue labels unreadable/);
  });

  test("refuses an incomplete PR lifecycle response", async () => {
    const reader = ghReader(async () => JSON.stringify({
      headRefOid: "abc1234def", title: "Queue", body: "", author: { login: "author" },
    }));
    await expect(reader.pullRequest("rfcclub/anima", 80)).rejects.toThrow(/state|merged/i);
  });

  test("a hanging gh killed by the timeout surfaces a timeout error", async () => {
    const fakeGh = join(root, "fake-gh.js");
    writeFileSync(fakeGh, "#!/usr/bin/env node\nsetTimeout(() => {}, 10000);\n");
    chmodSync(fakeGh, 0o755);
    const reader = ghReader(async (args) => spawnGh(fakeGh, 100)(args), 100);
    await expect(reader.pullRequest("rfcclub/anima", 80)).rejects.toThrow(/timed out after 100ms/);
  });

  test("a gh killed at the deadline is a timeout even when it wrote to stderr", async () => {
    // Bun's spawn timeout is the only reason gh dies 143 in this runner; whatever gh wrote before the kill must not
    // turn the outage into an unrecognised `exited 143` string (rfcclub/anima#426 review).
    const fakeGh = join(root, "fake-gh-noisy.sh");
    writeFileSync(fakeGh, "#!/bin/sh\nprintf 'resolving...\\n' >&2\nsleep 10\n");
    chmodSync(fakeGh, 0o755);
    const reader = ghReader(async (args) => spawnGh(fakeGh, 100)(args), 100);
    const started = Date.now();
    const error = await reader.pullRequest("rfcclub/anima", 80).then(() => null, (caught: unknown) => caught as Error);
    expect(error?.message).toMatch(/timed out after 100ms/);
    expect(error?.message).not.toMatch(/exited 143/);
    // The shell forks `sleep`, which inherits the stderr write end and survives the kill; a drain that waits for the
    // pipe to close waits out the whole sleep instead of the deadline (rfcclub/anima#426 review, a CI hang).
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("a 5xx from gh is thrown as a server error", async () => {
    const fakeGh = join(root, "fake-gh.sh");
    writeFileSync(fakeGh, "#!/bin/sh\nprintf 'gh: Server Error (HTTP 502)\n' >&2\nexit 1\n");
    chmodSync(fakeGh, 0o755);
    const reader = ghReader(async (args) => spawnGh(fakeGh, 1000)(args), 1000);
    await expect(reader.pullRequest("rfcclub/anima", 80)).rejects.toThrow(/Server Error/);
  });

  test("issueState reads comments that are pretty-printed, one per value, and carries updated_at", async () => {
    // `--jq '.[]'` pretty-prints an object across many lines; a line-split read threw on the first fragment and lost
    // every comment on the issue (rfcclub/anima#783 review).
    const comments = [
      { id: 1, body: "Approved.\n\n<!-- anima-approval:abcdef123456 -->", user: { login: "cleo-gotako[bot]" }, updated_at: "2026-11-01T10:00:00Z", html_url: "u1" },
      { id: 2, body: "Not ready.", user: { login: "pia-gotako[bot]" }, updated_at: "2026-11-01T11:00:00Z", html_url: "u2" },
    ];
    const reader = ghReader(async (args) => {
      if (args[1]?.includes("/comments")) return comments.map((c) => JSON.stringify(c, null, 2)).join("\n");
      return JSON.stringify({ title: "Intent", body: "BODY", labels: [{ name: "orca:intent" }], user: { login: "rfcclub" } });
    });
    const state = await reader.issueState!("rfcclub/anima", 7);
    expect(state.comments).toEqual([
      { id: 1, body: comments[0]!.body, author: "cleo-gotako[bot]", updatedAt: "2026-11-01T10:00:00Z", url: "u1" },
      { id: 2, body: "Not ready.", author: "pia-gotako[bot]", updatedAt: "2026-11-01T11:00:00Z", url: "u2" },
    ]);
  });

  test("parseJsonValues frames values by their braces, so every gh framing yields the same items", () => {
    const rows = [{ id: 1, body: "a\nb" }, { id: 2, body: "c" }];
    // One object per line, pretty-printed objects, and a single JSON array are all the same list.
    expect(parseJsonValues(rows.map((r) => JSON.stringify(r)).join("\n"))).toEqual(rows);
    expect(parseJsonValues(rows.map((r) => JSON.stringify(r, null, 2)).join("\n"))).toEqual(rows);
    expect(parseJsonValues(JSON.stringify(rows))).toEqual(rows);
    expect(parseJsonValues("")).toEqual([]);
    // A brace inside a string does not end the value early.
    expect(parseJsonValues('{"body":"} not the end {"}')).toEqual([{ body: "} not the end {" }]);
  });
});

describe("startMeshJobConsumer", () => {
  test("absent config → null, and no timer", () => {
    const lines: string[] = [];
    const handle = startMeshJobConsumer({ configPath: "/nonexistent/mesh-jobs.json", presence: null, log: (_l, m) => lines.push(m) });
    expect(handle).toBeNull();
    expect(lines).toEqual([]);
  });

  test("invalid config → null, logged without throwing", () => {
    const lines: string[] = [];
    const handle = startMeshJobConsumer({ configPath: import.meta.path, presence: null, log: (level, m) => lines.push(`${level} ${m}`) });
    expect(handle).toBeNull();
    expect(lines.some((line) => line.startsWith("error mesh job consumer"))).toBe(true);
  });

  function validConfig(): { path: string; cleanup: () => void } {
    const dir = mkdtempSync(join(tmpdir(), "mesh-jobs-start-"));
    const path = join(dir, "mesh-jobs.json");
    writeFileSync(path, JSON.stringify({ gatewayUrl: "http://127.0.0.1:1526", workers: [{ agent: "finn" }] }));
    chmodSync(path, 0o600);
    return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }

  // AJ-16: the worker has no credential of its own, so without mesh presence it cannot work.
  test("valid config but no mesh presence → null, logged", () => {
    const { path, cleanup } = validConfig();
    const lines: string[] = [];
    const handle = startMeshJobConsumer({ configPath: path, presence: null, log: (level, m) => lines.push(`${level} ${m}`) });
    cleanup();
    expect(handle).toBeNull();
    expect(lines).toEqual(["error mesh job consumer needs mesh presence (ANIMA_MESH_PRESENCE=on) — off"]);
  });

  test("valid config with presence → started, logging each worker by mesh ID", () => {
    const { path, cleanup } = validConfig();
    const logged: Array<Record<string, unknown> | undefined> = [];
    const presence = { meshId: (agent: string) => `${agent}-anima-1a2b3c4d@m`, inbox: () => null };
    const handle = startMeshJobConsumer({ configPath: path, presence, log: (_level, _m, fields) => logged.push(fields) });
    cleanup();
    expect(handle).not.toBeNull();
    handle!();
    expect(logged).toEqual([{ workers: ["finn-anima-1a2b3c4d@m"], intervalMs: 60_000 }]);
  });
});
