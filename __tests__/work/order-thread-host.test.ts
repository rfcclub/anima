import { describe, expect, test } from "bun:test";
import {
  hostHandleThreads,
  parseThreadReplyFile,
  publisherThreadActions,
  threadReplyContract,
  type HostThread,
  type ThreadHostActions,
} from "../../src/work/order-thread-host";
import { formatUnresolvedThreads } from "../../src/work/order-threads";

const HEAD = "c".repeat(40);
// Built at runtime so no committed line matches the publish guard's token shape.
const TOKEN = "ghp_" + "a1b2c3d4e5".repeat(4);

function fake(threads: HostThread[]) {
  const calls: string[] = [];
  const actions: ThreadHostActions = {
    list: async () => threads,
    reply: async (id, body) => { calls.push(`reply ${id}: ${body}`); },
    resolve: async (thread) => { calls.push(`resolve ${thread}`); },
  };
  return { actions, calls };
}

describe("hostHandleThreads (#1130)", () => {
  test("an outdated thread with a declined entry gets the worker's reply and stays open", async () => {
    const { actions, calls } = fake([{ thread: "T1", outdated: true, commentId: 11 }]);
    const text = JSON.stringify([{ thread: "T1", status: "declined", reply: "not needed" }]);
    const res = await hostHandleThreads({ actions, newHead: HEAD, replyFileText: text });
    expect(res).toEqual({ ok: true, resolved: [], declined: ["T1"] });
    expect(calls).toEqual(["reply 11: not needed"]);
  });

  test("a reply already posted is not posted again, and reply text is redacted", async () => {
    const { actions, calls } = fake([
      { thread: "T1", outdated: false, commentId: 11, lastCommentBody: "done" },
      { thread: "T2", outdated: false, commentId: 12 },
    ]);
    const text = JSON.stringify([
      { thread: "T1", status: "fixed", reply: "done" },
      { thread: "T2", status: "fixed", reply: `key ${TOKEN} used` },
    ]);
    await hostHandleThreads({ actions, newHead: HEAD, replyFileText: text });
    expect(calls[0]).toBe("resolve T1");
    expect(calls[1]).not.toContain(TOKEN);
  });

  test("outdated threads get a reply naming the new head and are resolved", async () => {
    const { actions, calls } = fake([{ thread: "T1", outdated: true, commentId: 11 }]);
    const res = await hostHandleThreads({ actions, newHead: HEAD, replyFileText: undefined });
    expect(res).toEqual({ ok: true, resolved: ["T1"], declined: [] });
    expect(calls).toEqual([`reply 11: The code this thread points at was changed in ${HEAD.slice(0, 12)}.`, "resolve T1"]);
  });

  test("a thread that is not outdated and has no entry fails the order, naming it, and nothing is posted", async () => {
    const { actions, calls } = fake([
      { thread: "T1", outdated: true, commentId: 11 },
      { thread: "T2", outdated: false, commentId: 12 },
    ]);
    const res = await hostHandleThreads({ actions, newHead: HEAD, replyFileText: "[]" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("T2");
    expect(calls).toEqual([]);
  });

  test("declined is replied to and not resolved; fixed is replied to and resolved", async () => {
    const { actions, calls } = fake([
      { thread: "T1", outdated: false, commentId: 11 },
      { thread: "T2", outdated: false, commentId: 12 },
    ]);
    const file = JSON.stringify([
      { thread: "T1", status: "declined", reply: "Not a defect: the guard exists." },
      { thread: "T2", status: "fixed", reply: "Fixed in the new commit." },
    ]);
    const res = await hostHandleThreads({ actions, newHead: HEAD, replyFileText: file });
    expect(res).toEqual({ ok: true, resolved: ["T2"], declined: ["T1"] });
    expect(calls).toEqual([
      "reply 11: Not a defect: the guard exists.",
      "reply 12: Fixed in the new commit.",
      "resolve T2",
    ]);
  });

  test("the host never resolves a thread it did not reply to, and ignores entries for unknown threads", async () => {
    const { actions, calls } = fake([{ thread: "T1", outdated: false, commentId: 11 }]);
    const file = JSON.stringify([
      { thread: "T1", status: "fixed", reply: "done" },
      { thread: "OTHER", status: "fixed", reply: "x" },
    ]);
    await hostHandleThreads({ actions, newHead: HEAD, replyFileText: file });
    expect(calls.filter((c) => c.startsWith("resolve"))).toEqual(["resolve T1"]);
    expect(calls.some((c) => c.includes("OTHER"))).toBe(false);
  });

  test("a malformed reply file leaves threads unresolved and says why", async () => {
    const { actions, calls } = fake([{ thread: "T1", outdated: false, commentId: 11 }]);
    const res = await hostHandleThreads({ actions, newHead: HEAD, replyFileText: "not json" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("not valid JSON");
    expect(calls).toEqual([]);
  });

  test("without a new head an outdated thread with no entry is not auto-resolved (#1137)", async () => {
    const { actions, calls } = fake([{ thread: "T1", outdated: true, commentId: 11 }]);
    const res = await hostHandleThreads({ actions, newHead: HEAD, replyFileText: "[]", autoResolveOutdated: false });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("T1");
    expect(calls).toEqual([]);
  });

  test("without a new head the reply file answers outdated threads and resolves them (#1137)", async () => {
    const { actions, calls } = fake([{ thread: "T1", outdated: true, commentId: 11 }]);
    const file = JSON.stringify([{ thread: "T1", status: "fixed", reply: "Already fixed at the current head." }]);
    const res = await hostHandleThreads({ actions, newHead: HEAD, replyFileText: file, autoResolveOutdated: false });
    expect(res).toEqual({ ok: true, resolved: ["T1"], declined: [] });
    expect(calls).toEqual(["reply 11: Already fixed at the current head.", "resolve T1"]);
  });

  test("no unresolved threads is a success without any call", async () => {
    const { actions, calls } = fake([]);
    expect(await hostHandleThreads({ actions, newHead: HEAD, replyFileText: undefined })).toEqual({ ok: true, resolved: [], declined: [] });
    expect(calls).toEqual([]);
  });
});

describe("reply file and prompt", () => {
  test("parseThreadReplyFile rejects bad status, empty reply and duplicates", () => {
    expect("problem" in parseThreadReplyFile('[{"thread":"a","status":"maybe","reply":"x"}]')).toBe(true);
    expect("problem" in parseThreadReplyFile('[{"thread":"a","status":"fixed","reply":" "}]')).toBe(true);
    expect("problem" in parseThreadReplyFile('[{"thread":"a","status":"fixed","reply":"x"},{"thread":"a","status":"fixed","reply":"y"}]')).toBe(true);
    expect("entries" in parseThreadReplyFile('[{"thread":"a","status":"fixed","reply":"x"}]')).toBe(true);
  });

  test("the contract names the file and the thread ids appear in the review text", () => {
    expect(threadReplyContract("/w/tmp/order-thread-replies.json")).toContain("/w/tmp/order-thread-replies.json");
    expect(formatUnresolvedThreads([{ id: "PRRT_1", path: "a.ts", line: 3, author: "r", body: "fix" }])).toContain("[thread PRRT_1]");
  });
});

describe("publisherThreadActions", () => {
  test("maps the publisher's replies and refuses on an Error result", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const actions = publisherThreadActions(async (args) => {
      sent.push(args);
      if (args.action === "review_threads") {
        return JSON.stringify({ status: "ok", truncated: false, threads: [{ thread: "T1", outdated: true, comments: [{ id: 5 }] }] });
      }
      return args.action === "review_resolve" ? "Error: four-eyes: only x may resolve" : JSON.stringify({ status: "ok" });
    });
    expect(await actions.list()).toEqual([{ thread: "T1", outdated: true, commentId: 5 }]);
    await actions.reply(5, "hi");
    await expect(actions.resolve("T1")).rejects.toThrow("four-eyes");
    expect(sent[1]).toEqual({ action: "review_reply", comment: 5, body: "hi" });
  });
});

describe("kiro prompt contract", () => {
  test("a resolve-review prompt carries the reply-file contract and not the publish-tool line", async () => {
    const { buildKiroOrderPrompt } = await import("../../src/work/adapter-kiro");
    const text = buildKiroOrderPrompt({ repo: "a/b", branch: "x", kind: "resolve-review", prNumber: 3, threadReplyFile: "/w/tmp/order-thread-replies.json" });
    expect(text).toContain("/w/tmp/order-thread-replies.json");
    expect(text).not.toContain("review_resolve");
    expect(buildKiroOrderPrompt({ repo: "a/b", branch: "x", kind: "implement", threadReplyFile: "/w/f.json" })).not.toContain("/w/f.json");
  });
});
