import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MeshJobsWorkConfig } from "../../src/mesh-jobs/config";
import type { PullRequestReview } from "../../src/mesh-jobs/consumer";
import type { ReviewInfo } from "../../src/work/evidence";
import { parseKiroReviewStream, verifyTextOnlyAgent } from "../../src/work/kiro-review-cli";
import type { LaneProvider } from "../../src/work/lane-providers";
import { WorkOrderQueue } from "../../src/work/order-queue";
import { createReviewOrderWorkerTick } from "../../src/work/review-order-worker";

const HEAD = "1".repeat(40);
const KIRO: LaneProvider = { kind: "kiro", provider: "kiro", model: "auto", slots: 1, trust: false, anyRepo: true };
const NO_TOOLS = {
  name: "review-isolated", tools: [], allowedTools: [], mcpServers: {}, hooks: {}, toolsSettings: {}, resources: [],
  includeMcpJson: false, includePowers: false,
};

// The event shape captured from kiro-cli 3.11.1 (`chat --v3 --output-format stream-json`), trimmed.
const update = (body: Record<string, unknown>): string => JSON.stringify({ type: "sessionUpdate", data: { sessionId: "sess_1", update: body } });
const mode = (agent: string): string => update({ sessionUpdate: "config_option_update", configOptions: [{ id: "mode", currentValue: agent }, { id: "model", currentValue: "auto" }] });
function chunk(text: string): string {
  return update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
}
const END = JSON.stringify({ type: "runFinished", data: { sessionId: "sess_1", status: "success", stopReason: "end_turn", finalTextTruncated: false } });
const APPROVE = "Reviewer: carin\nAPPROVE\n\nLooks fine.";

function config(cloneUrl: string): MeshJobsWorkConfig {
  return {
    author: "finn", authorActor: "finn-bot", authorMeshId: "finn@host", extraAuthors: [], maxConcurrentWorks: 1,
    enqueuer: "finn", base: "master",
    reviewers: [{ agent: "carin", meshId: "carin@host", login: "carin-bot" }],
    externalReviewers: [], hostPublish: false, orderMode: "active", reviewOrderMode: "active",
    staleChangeRequestMs: 7_200_000, reviseStallMs: 7_200_000, releaseBackoffMs: 30_000, reconcileIntervalMs: 60_000,
    perToolCallMs: 120_000, cloneUrl, provider: "anthropic", model: "sonnet",
  } as unknown as MeshJobsWorkConfig;
}

describe("review order on a kiro slot (#1466)", () => {
  let dir = "";
  let home = "";
  let savedHome: string | undefined;
  let queue: WorkOrderQueue;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "anima-review-kiro-"));
    home = join(dir, "home");
    mkdirSync(join(home, ".kiro", "agents"), { recursive: true });
    writeFileSync(join(home, ".kiro", "agents", "review-isolated.json"), JSON.stringify(NO_TOOLS));
    savedHome = process.env.HOME;
    process.env.HOME = home;
    queue = WorkOrderQueue.open(join(dir, "orders.db"));
    const repo = join(dir, "org-repo");
    mkdirSync(repo, { recursive: true });
    const git = (args: string[]) => Bun.spawnSync({ cmd: ["git", "-C", repo, ...args], stdout: "pipe", stderr: "pipe" });
    git(["init", "-q", "-b", "master"]);
    writeFileSync(join(repo, "README.md"), "hello\n");
    git(["add", "-A"]);
    git(["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "init"]);
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A fake plain CLI: records its argv, working directory and token variables, then runs `body`. */
  function fakeCli(body: string): string {
    const script = join(dir, "fake-cli.ts");
    const wrapper = join(dir, "kiro-cli");
    writeFileSync(
      script,
      `import { appendFileSync, readdirSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(join(dir, "calls.log"))}, JSON.stringify({ args, cwd: process.cwd(), gh: process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? null, entries: readdirSync(".") }) + "\\n");
const event = (update) => JSON.stringify({ type: "sessionUpdate", data: { sessionId: "sess_1", update } });
const line = (text) => event({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const end = JSON.stringify({ type: "runFinished", data: { sessionId: "sess_1", status: "success", stopReason: "end_turn" } });
console.log(event({ sessionUpdate: "config_option_update", configOptions: [{ id: "mode", currentValue: "review-isolated" }] }));
${body}
`,
    );
    writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    chmodSync(wrapper, 0o755);
    return wrapper;
  }

  const answerBody = (text: string) => `console.log(line(${JSON.stringify(text)})); console.log(end);`;

  async function run(opts: {
    binary: string;
    prAuthor?: string;
    noAgent?: boolean;
    accepted?: boolean;
    diff?: string;
    lanes?: LaneProvider[];
    turnTimeoutMs?: number;
    wait?: (rev: string) => boolean;
    refuse?: (body: string) => boolean;
  }): Promise<{ order: string; posted: Array<{ event: string; agent: string }>; turns: number }> {
    const rev = queue.enqueue({ kind: "review", repo: "org/repo", prNumber: 42, prHead: HEAD, assignee: "carin" }).order;
    const treeDir = join(dir, "review-tree");
    mkdirSync(treeDir, { recursive: true });
    let reviews: PullRequestReview[] = [];
    let scanner: ReviewInfo[] = [];
    const posted: Array<{ event: string; agent: string }> = [];
    let turns = 0;
    const stop = await createReviewOrderWorkerTick({
      config: config(join(dir, "org-repo")),
      queue,
      workRootBase: join(dir, "work-root"),
      intervalMs: 100,
      runOnStart: true,
      log: (l, m, f) => { if (process.env.DBG) console.log(l, m, JSON.stringify(f)); },
      lanes: opts.lanes ?? [KIRO],
      kiro: { binary: opts.binary, accepted: opts.accepted ?? true, ...(opts.noAgent ? {} : { agent: "review-isolated" }) },
      ...(opts.turnTimeoutMs ? { turnTimeoutMs: opts.turnTimeoutMs } : {}),
      github: {
        pullRequest: async () => ({ headSha: HEAD, baseRef: "master", state: "open", merged: false, title: "T", body: "", author: opts.prAuthor ?? "finn-bot" }),
        diff: async () => opts.diff ?? "diff --git a/a.ts b/a.ts\n+export const x = 1;\n",
        issue: async () => ({ title: "", body: "", labels: [] }),
        reviews: async () => reviews,
        repositoryVisibility: async () => "public",
      },
      listOpenPrs: async () => [],
      readPrFeedback: async () => ({ headSha: HEAD, state: "open", merged: false, authorLogin: opts.prAuthor ?? "finn-bot", changeRequests: 0, unresolvedComments: 0, reviewRound: 0 }),
      readPrReviews: async () => scanner,
      prepareReviewTree: async () => ({ dir: treeDir, dispose: () => {} }),
      postReview: async ({ agent, event, body }) => {
        if (opts.refuse?.(body)) throw new Error("Error: not found at the PR head: state.json. Cite only files that exist in the PR or the repository, then submit the review again.");
        posted.push({ event, agent });
        const now = new Date(Date.now() + 1000).toISOString();
        reviews = [{ commitId: HEAD, body, submittedAt: now, url: "u", authorType: "Bot" }];
        scanner = [{ id: 1, state: event === "APPROVE" ? "APPROVED" : "COMMENTED", commitId: HEAD, authorLogin: `${agent}-bot`, authorType: "Bot", url: "", submittedAt: now, body }];
      },
      markReviewed: async () => {},
      runTurn: async () => {
        turns++;
        return { finalText: "Reviewer: carin\nAPPROVE\n\nfrom a provider" };
      },
    });
    for (let i = 0; i < 700; i++) {
      const state = queue.get(rev.orderId)?.state;
      if (opts.wait ? opts.wait(rev.orderId) : state === "done" || state === "dropped") break;
      await Bun.sleep(20);
    }
    await stop();
    return { order: rev.orderId, posted, turns };
  }

  const provider: LaneProvider = { provider: "claude", model: "sonnet", slots: 1 };
  const otherSlotTakes = () => queue.list({ state: "done", lane: "review" }).length > 0;

  test("one review on the current head from the streamed answer, plain CLI, no token, no trust", async () => {
    const out = await run({ binary: fakeCli(answerBody(APPROVE)) });
    expect(out.posted).toEqual([{ event: "APPROVE", agent: "carin" }]);
    expect(out.turns).toBe(0);
    expect(queue.get(out.order)?.state).toBe("done");
    const calls = (await Bun.file(join(dir, "calls.log")).text()).trim().split("\n").map((l) => JSON.parse(l));
    expect(calls).toHaveLength(1);
    const args: string[] = calls[0].args;
    expect(args.slice(0, 6)).toEqual(["chat", "--v3", "--workspace-trust=untrusted", "--agent", "review-isolated", "--trust-tools="]);
    expect(args).toContain("stream-json");
    expect(args).not.toContain("--trust-all-tools");
    expect(args).not.toContain("--resume");
    expect(calls[0].cwd).not.toBe(join(dir, "review-tree"));
    expect(calls[0].entries).toEqual([]);
    expect(calls[0].gh).toBeNull();
  });

  test("a finished review on a kiro slot carries the prompt size and its credits (#1533)", async () => {
    const paid = `console.log(line(${JSON.stringify(APPROVE)})); console.log(JSON.stringify({ type: "runFinished", data: { status: "success", stopReason: "end_turn", usage: { credits: 0.5 } } }));`;
    const out = await run({ binary: fakeCli(paid) });
    const order = queue.get(out.order);
    expect(order?.state).toBe("done");
    expect(order?.credits).toBe(0.5);
    expect(order?.promptChars).toBeGreaterThan(100);
  });

  test("a kiro review whose stream reports no credits records them as unreported (#1533)", async () => {
    const out = await run({ binary: fakeCli(answerBody(APPROVE)) });
    expect(queue.get(out.order)?.credits).toBe("unreported");
    expect(queue.get(out.order)?.promptChars).toBeGreaterThan(100);
  });

  test("a tool call in the stream is never an approval", async () => {
    const body = `console.log(line("Reviewer: carin\\nAPPROVE\\n\\nok"));
console.log(event({ sessionUpdate: "tool_call", title: "shell" }));
console.log(end);`;
    const out = await run({ binary: fakeCli(body), lanes: [KIRO, provider], wait: otherSlotTakes });
    expect(out.posted).toEqual([{ event: "APPROVE", agent: "carin" }]);
    expect(out.turns).toBe(1);
  }, 20_000);

  test("a permission request is never an approval", async () => {
    const body = `console.log(JSON.stringify({ type: "permissionRequest", data: {} })); console.log(end);`;
    const out = await run({ binary: fakeCli(body), lanes: [KIRO, provider], wait: otherSlotTakes });
    expect(out.turns).toBe(1);
  }, 20_000);

  test("a missing final answer is never an approval", async () => {
    const out = await run({ binary: fakeCli("console.log(end);") });
    expect(out.posted).toEqual([]);
    expect(queue.get(out.order)?.state).not.toBe("done");
  });

  test("an unreadable answer is never an approval", async () => {
    const out = await run({ binary: fakeCli(answerBody("I think this is fine, ship it")) });
    expect(out.posted).toEqual([]);
    expect(queue.get(out.order)?.state).not.toBe("done");
  });

  test("a stream that ends without an end of turn is never an approval", async () => {
    const out = await run({ binary: fakeCli(`console.log(line(${JSON.stringify(APPROVE)}));`) });
    expect(out.posted).toEqual([]);
    expect(queue.get(out.order)?.state).not.toBe("done");
  });

  test("a timeout is never an approval", async () => {
    const out = await run({ binary: fakeCli("await new Promise((r) => setTimeout(r, 30000));"), turnTimeoutMs: 1000 });
    expect(out.posted).toEqual([]);
    expect(queue.get(out.order)?.state).not.toBe("done");
  }, 20_000);

  test("a self-review assignment never starts Kiro and never approves", async () => {
    const out = await run({ binary: fakeCli(answerBody(APPROVE)), prAuthor: "carin-bot" });
    expect(out.posted).toEqual([]);
    expect(await Bun.file(join(dir, "calls.log")).exists()).toBe(false);
  });

  test("a Kiro failure puts the order back and another slot takes it", async () => {
    const out = await run({ binary: fakeCli(`console.error("out of credits"); process.exit(1);`), lanes: [KIRO, provider], wait: otherSlotTakes });
    expect(out.posted).toEqual([{ event: "APPROVE", agent: "carin" }]);
    expect(out.turns).toBe(1);
  }, 20_000);

  test("without an agent Kiro never starts and the order goes to another slot", async () => {
    const out = await run({ binary: fakeCli(answerBody(APPROVE)), noAgent: true, lanes: [KIRO, provider], wait: otherSlotTakes });
    expect(await Bun.file(join(dir, "calls.log")).exists()).toBe(false);
    expect(out.turns).toBe(1);
  }, 20_000);

  test("until the operator accepts the isolation Kiro never starts", async () => {
    const out = await run({ binary: fakeCli(answerBody(APPROVE)), accepted: false, lanes: [KIRO, provider], wait: otherSlotTakes });
    expect(await Bun.file(join(dir, "calls.log")).exists()).toBe(false);
    expect(out.turns).toBe(1);
  }, 20_000);

  test("an agent with tools is refused before the first prompt", async () => {
    writeFileSync(join(home, ".kiro", "agents", "review-isolated.json"), JSON.stringify({ ...NO_TOOLS, tools: ["fs_read"] }));
    const out = await run({ binary: fakeCli(answerBody(APPROVE)), lanes: [KIRO, provider], wait: otherSlotTakes });
    expect(await Bun.file(join(dir, "calls.log")).exists()).toBe(false);
    expect(out.turns).toBe(1);
  }, 20_000);

  test("an incomplete diff never runs Kiro", async () => {
    const big = "diff --git a/a.ts b/a.ts\n+" + "x".repeat(400_000) + "\n";
    const out = await run({ binary: fakeCli(answerBody(APPROVE)), diff: big + big.replace(/a\.ts/g, "b.ts"), lanes: [KIRO, provider], wait: otherSlotTakes });
    expect(await Bun.file(join(dir, "calls.log")).exists()).toBe(false);
    expect(out.posted.every((p) => p.event !== "APPROVE" || out.turns === 1)).toBe(true);
  }, 20_000);

  test("an incomplete diff on a lane of one Kiro slot runs on the reviewer's own chain, never Kiro (#1528)", async () => {
    const big = "diff --git a/a.ts b/a.ts\n+" + "x".repeat(400_000) + "\n";
    const out = await run({ binary: fakeCli(answerBody(APPROVE)), diff: big + big.replace(/a\.ts/g, "b.ts"), lanes: [KIRO], wait: otherSlotTakes });
    expect(await Bun.file(join(dir, "calls.log")).exists()).toBe(false);
    expect(out.turns).toBe(1);
    expect(out.posted).toEqual([{ event: "APPROVE", agent: "carin" }]);
  }, 30_000);

  test("a diff that fits on a lane of one Kiro slot still runs Kiro (#1528)", async () => {
    const out = await run({ binary: fakeCli(answerBody(APPROVE)), lanes: [KIRO] });
    expect(await countCalls()).toBe(1);
    expect(out.turns).toBe(0);
  }, 20_000);

  const BAD = "Reviewer: carin\nAPPROVE\n\nSee state.json.";
  const countCalls = async () => (await Bun.file(join(dir, "calls.log")).text()).trim().split("\n").length;

  test("a refused citation gets one more turn with the refusal and posts the corrected review", async () => {
    const body = `console.log(line(require("node:fs").readFileSync(${JSON.stringify(join(dir, "calls.log"))}, "utf8").trim().split("\\n").length > 1 ? ${JSON.stringify(APPROVE)} : ${JSON.stringify(BAD)})); console.log(end);`;
    const out = await run({ binary: fakeCli(body), refuse: (b) => b.includes("state.json") });
    expect(out.posted).toEqual([{ event: "APPROVE", agent: "carin" }]);
    expect(await countCalls()).toBe(2);
    const calls = (await Bun.file(join(dir, "calls.log")).text()).trim().split("\n").map((l) => JSON.parse(l));
    expect(calls[1].args[calls[1].args.length - 1]).toContain("not found at the PR head: state.json");
    expect(queue.get(out.order)?.state).toBe("done");
  });

  test("two refused citations post nothing", async () => {
    const out = await run({ binary: fakeCli(answerBody(BAD)), refuse: (b) => b.includes("state.json") });
    expect(out.posted).toEqual([]);
    expect(await countCalls()).toBe(2);
    expect(queue.get(out.order)?.state).not.toBe("done");
  });

  test("the Kiro prompt never tells the session to call the GitHub tool", async () => {
    await run({ binary: fakeCli(answerBody(APPROVE)) });
    const calls = (await Bun.file(join(dir, "calls.log")).text()).trim().split("\n").map((l) => JSON.parse(l));
    const msg: string = calls[0].args[calls[0].args.length - 1];
    expect(msg).not.toContain("anima_github");
    expect(msg).toContain("the host posts the review");
  });
});

describe("kiro review agent and stream checks (#1466)", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "anima-kiro-agent-"));
    mkdirSync(join(dir, "home", ".kiro", "agents"), { recursive: true });
    mkdirSync(join(dir, "cwd"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const check = (spec: unknown, agent = "a") => {
    writeFileSync(join(dir, "home", ".kiro", "agents", `${agent}.json`), JSON.stringify(spec));
    return verifyTextOnlyAgent(agent, { home: join(dir, "home"), cwd: join(dir, "cwd") });
  };

  test("accepts only an agent with no tools, servers, hooks, resources or powers", () => {
    expect(check({ ...NO_TOOLS, name: "a" }).ok).toBe(true);
    expect(check({ ...NO_TOOLS, name: "a", tools: ["*"] }).ok).toBe(false);
    expect(check({ ...NO_TOOLS, name: "a", allowedTools: ["fs_read"] }).ok).toBe(false);
    expect(check({ ...NO_TOOLS, name: "a", mcpServers: { x: {} } }).ok).toBe(false);
    expect(check({ ...NO_TOOLS, name: "a", hooks: { agentSpawn: [{}] } }).ok).toBe(false);
    expect(check({ ...NO_TOOLS, name: "a", resources: ["file://x"] }).ok).toBe(false);
    expect(check({ ...NO_TOOLS, name: "a", includeMcpJson: true }).ok).toBe(false);
    expect(check({ ...NO_TOOLS, name: "a", includePowers: undefined }).ok).toBe(false);
    expect(check({ ...NO_TOOLS, name: "other" }).ok).toBe(false);
  });

  test("refuses a missing spec, a bad name, a shadow and a directory that is not empty", () => {
    expect(verifyTextOnlyAgent("nope", { home: join(dir, "home"), cwd: join(dir, "cwd") }).ok).toBe(false);
    expect(verifyTextOnlyAgent("../x", { home: join(dir, "home"), cwd: join(dir, "cwd") }).ok).toBe(false);
    expect(check({ ...NO_TOOLS, name: "a" }).ok).toBe(true);
    mkdirSync(join(dir, "cwd", ".kiro", "agents"), { recursive: true });
    expect(check({ ...NO_TOOLS, name: "a" }).ok).toBe(false);
  });

  test("the stream parser keeps line breaks and refuses tools, asks, junk and a missing end", () => {
    const parse = (lines: string[], max?: number) => parseKiroReviewStream(lines.join("\n"), "a", max);
    const ok = parse([mode("vibe"), mode("a"), chunk("Reviewer: a\n"), chunk("APPROVE\n\nok"), END]);
    expect(ok).toEqual({ ok: true, answer: "Reviewer: a\nAPPROVE\n\nok", credits: "unreported" });
    const paid = JSON.stringify({ type: "runFinished", data: { status: "success", stopReason: "end_turn", usage: { credits: 0.25 } } });
    expect(parse([mode("a"), chunk("x"), paid])).toEqual({ ok: true, answer: "x", credits: 0.25 });
    expect(parse([mode("a"), chunk("x"), "not json", END]).ok).toBe(false);
    expect(parse([mode("a"), chunk("x")]).ok).toBe(false);
    expect(parse([mode("a"), END]).ok).toBe(false);
    expect(parse([mode("a"), chunk("x".repeat(100)), END], 50).ok).toBe(false);
    expect(parse([mode("a"), chunk("x"), JSON.stringify({ type: "runFinished", data: { status: "success", stopReason: "cancelled" } })]).ok).toBe(false);
    expect(parse([mode("a"), chunk("x"), update({ sessionUpdate: "tool_call_update" }), END])).toMatchObject({ ok: false, kind: "tool" });
  });

  test("an answer from another agent or a failed run is never a verdict", () => {
    // The default mode has tools: an answer given under it, or before the agent is selected, does not count.
    expect(parseKiroReviewStream([mode("vibe"), chunk("APPROVE"), END].join("\n"), "a")).toMatchObject({ ok: false, kind: "agent" });
    expect(parseKiroReviewStream([chunk("APPROVE"), mode("a"), END].join("\n"), "a")).toMatchObject({ ok: false, kind: "agent" });
    const failed = JSON.stringify({ type: "runError", data: { stage: "init", message: "agent needs upgrading" } });
    expect(parseKiroReviewStream([mode("a"), failed].join("\n"), "a")).toMatchObject({ ok: false, kind: "missing" });
  });
});
