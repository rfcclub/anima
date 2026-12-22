/**
 * work-lane-telemetry (rfcclub/anima#715): one local record per ended session and per ended work, written while the
 * lane runs, a bounded reason code on blocked outcomes, a current (not first-write-wins) outcome, and the windowed
 * report per adapter, per author and per model. A telemetry failure is logged and leaves the session result alone.
 *
 * Real work store and consumer; the cost ledger is a real TokenLedger on its own temp database; git reads are scripted.
 */

import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MeshJobConsumer, type JobsPort, type GitHubReader } from "../../src/mesh-jobs/consumer";
import { LeaseLostError, type MeshClaim, type MeshJob, type MeshJobReport } from "../../src/mesh-jobs/client";
import { WorkStore, boundedReason, type SessionTelemetry } from "../../src/work/store";
import { createWorkHandler, type SessionExecutor, type SessionResult } from "../../src/work/consumer";
import { issueDigest12 } from "../../src/work/approval";
import { loadWorkConfig } from "../../src/work/config";
import { TokenLedger } from "../../src/cost/ledger";
import type { PricingConfig } from "../../src/cost/pricing";
import { buildLaneReport, createSessionTelemetryRecorder, formatLaneReport, readLaneReport, sessionCostReader } from "../../src/work/telemetry";
import type { SessionTelemetryInput } from "../../src/work/telemetry";
import type { TreeRead } from "../../src/work/stops";
import { approvedSnapshot } from "../helpers/approved-issue";

const BODY = "Intent body v1";
const DIGEST = issueDigest12(BODY);
const REF = `wabc1234ef0.${DIGEST}`;
const WORK = "wabc1234ef0";
const HEAD = "a".repeat(40);

let root: string;
let dbPath: string;
let costPath: string;
let store: WorkStore;
let clock: number;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "work-telemetry-")));
  dbPath = join(root, "work.db");
  costPath = join(root, "cost.db");
  clock = 1_000_000;
  store = WorkStore.open(dbPath, { rootBase: root, now: () => clock });
});
afterEach(() => store.close());

function workJob(): MeshJob {
  return {
    id: "job-1", enqueuer: "owner@mesh", type: "start-work", target: { repo: "rfcclub/anima", kind: "issue", number: 7 },
    slots: 1, expiresAt: clock + 86_400_000, state: "queued", createdAt: clock, workRef: REF,
  } as MeshJob;
}

class FakeJobs implements JobsPort {
  queued: MeshJob[] = [];
  heartbeatError: Error | null = null;
  private n = 0;
  private claims = new Map<string, MeshJob>();
  async pending() { return this.queued.length; }
  async claim(): Promise<MeshClaim | null> {
    const job = this.queued.shift();
    if (!job) return null;
    const claim = { id: `claim-${++this.n}`, jobId: job.id, worker: "finn@anima", state: "active", leaseExpiresAt: clock + 300_000, evidenceRef: null } as MeshClaim;
    this.claims.set(job.id, job);
    return claim;
  }
  async getJob(id: string) { return this.claims.get(id)!; }
  async heartbeat(claimId: string): Promise<MeshClaim> {
    if (this.heartbeatError) throw this.heartbeatError;
    return { id: claimId } as MeshClaim;
  }
  reports: MeshJobReport[] = [];
  async report(claimId: string, report: MeshJobReport) { this.reports.push(report); return { id: claimId } as MeshClaim; }
  async release(claimId: string) { return { id: claimId } as MeshClaim; }
}

const github: GitHubReader = {
  async pullRequest() { throw new Error("not used"); },
  async diff() { throw new Error("not used"); },
  async issue() { return { title: "t", body: BODY }; },
  // The claim-time gate reads the issue snapshot for approval evidence bound to the revision (#780): without it a
  // start is refused before any session is reserved, so the session this suite measures would never run.
  async issueState() { return approvedSnapshot("t", BODY); },
  async reviews() { return []; },
};

class ScriptedExecutor implements SessionExecutor {
  readonly adapterKind = "loop";
  next: SessionResult = { stopCause: "done", iterations: 3, execMs: 60_000, cessation: "proven" };
  ready() { return { ok: true as const }; }
  async runSession(): Promise<SessionResult> { return this.next; }
}

/** A tree read that counts the commits and paths between the base and HEAD. */
function tree(head = HEAD): TreeRead {
  return (_tree, args) => {
    if (args[0] === "rev-list") return "2\n";
    if (args[0] === "diff") return "1\t0\tsrc/a.ts\n3\t1\tsrc/b.ts\n";
    if (args[0] === "rev-parse") return `${head}\n`;
    if (args[0] === "status") return "";
    throw new Error(`unexpected git ${args.join(" ")}`);
  };
}

/** Sonnet pricing, fixed, so a cost is a number the test can predict without a pricing file. */
const PRICES: PricingConfig = {
  claude: { "claude-sonnet-4-6": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
};

/** A cost ledger holding one session: two calls, 1000/200 tokens in total. */
function ledger(): TokenLedger {
  const l = new TokenLedger(new Database(costPath));
  const detail = [{ model: "claude-sonnet-4-6", inputTokens: 400, outputTokens: 80, cacheReadTokens: 0, cacheWriteTokens: 0 }];
  for (const [callId, latencyMs] of [["c1", 1000], ["c2", 500]] as const) {
    l.recordCall({
      callId, agentId: "finn", sessionId: "s", backend: "claude", startedAt: "2026-01-01T00:00:00.000Z",
      latencyMs, status: "ok", coverage: "complete", details: detail,
      work: { workId: WORK, jobId: "job-1", claimId: "claim-1", sessionNo: 1 },
    });
  }
  return l;
}

async function runOnce(
  executor: ScriptedExecutor, jobs = new FakeJobs(),
  over: {
    recordSessionTelemetry?: (input: SessionTelemetryInput) => unknown;
    log?: (level: "info" | "error", message: string, fields?: Record<string, unknown>) => void;
  } = {},
) {
  const handler = createWorkHandler({
    store, executor, github, heartbeatMs: 10, heartbeatTimeoutMs: 30, now: () => clock,
    config: loadWorkConfig({ caps: { sessionWallMs: 120 * 60_000 } }),
    collectEvidence: async () => ({ ok: false, reason: "no pull request" }),
    ...(over.recordSessionTelemetry ? { recordSessionTelemetry: over.recordSessionTelemetry } : {}),
    ...(over.log ? { log: over.log } : {}),
  });
  const consumer = new MeshJobConsumer({
    workers: [{ agent: "finn", jobs }], github, runTurn: async () => { throw new Error("review path not used"); },
    heartbeatMs: 10, turnTimeoutMs: 1000, now: () => clock, work: handler, releaseBackoffMs: 30_000,
    log: over.log ?? (() => {}),
  });
  jobs.queued.push(workJob());
  await consumer.tick();
}

/**
 * A real reserved-and-closed session of a work, so a telemetry row satisfies the foreign key. The clock advances by
 * `wallMs` between the reservation and the end, so the session ledger holds that wall time.
 */
function endedSession(workId = WORK, adapter = "loop", claimId = `c${Math.random()}`, wallMs = 60_000) {
  const reserved = store.reserveSession(workId, { jobId: "j", claimId }, adapter);
  if (!reserved.ok) throw new Error(reserved.reason);
  clock += wallMs;
  store.closeSession(reserved.session.sessionId, { iterations: 1, execMs: 1, stopCause: "done" });
  return store.getSession(reserved.session.sessionId)!;
}

const telemetryOf = (workId = WORK) => store.listSessionTelemetry({}).filter((row) => row.workId === workId);

describe("a session leaves exactly one telemetry record (AC-1, AC-4)", () => {
  test("the ended session's record carries the work, author, adapter, model, time, ledger totals and tree facts", async () => {
    ledger();
    const logs: string[] = [];
    const record = createSessionTelemetryRecorder({
      store, readCost: sessionCostReader(costPath, () => PRICES), read: tree(),
      baseSha: () => "b".repeat(40), log: (level, message) => logs.push(`${level} ${message}`),
    });
    await runOnce(new ScriptedExecutor(), new FakeJobs(), { recordSessionTelemetry: (input) => record(input as never) });

    const rows = telemetryOf();
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row).toMatchObject({
      workId: WORK, no: 1, author: "finn", adapter: "loop", model: "agnes-3.0-flash", kind: "start-work",
      iterations: 3, stopCause: "done", commits: 2, filesChanged: 2, openedPr: false, updatedPr: false,
      testsRun: null, testsPassed: null,
    });
    // The token and cost totals equal the cost-ledger rows linked to this session.
    expect(row.modelCalls).toBe(2);
    expect(row.modelMs).toBe(1500);
    expect(row.inputTokens).toBe(800);
    expect(row.outputTokens).toBe(160);
    // 800/1e6*3 + 160/1e6*15 = 0.0024 + 0.0024
    expect(row.costUsd).toBeCloseTo(0.0048, 6);
    expect(row.wallMs).toBeGreaterThanOrEqual(0);
    expect(logs).toEqual([]);
  });

  test("each session counts only its own commits and files, from the checkpoint the session before it left", () => {
    const work = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, config: loadWorkConfig({}), workId: WORK }).work;
    const BASE = "b".repeat(40);
    const CHECKPOINT = "c".repeat(40);
    const record = createSessionTelemetryRecorder({
      store,
      // A tree read whose numbers depend on the base it is asked about: the work base sees the first session's one
      // commit and one file, the first session's checkpoint sees nothing new.
      read: (_tree, args) => {
        const range = args[args.length - 1]!;
        if (args[0] === "rev-list") return range.startsWith(`${BASE}..`) ? "1\n" : "0\n";
        if (args[0] === "diff") return range.startsWith(`${BASE}..`) ? "1\t0\tsrc/a.ts\n" : "";
        throw new Error(`unexpected git ${args.join(" ")}`);
      },
      baseSha: () => BASE,
      sessionStart: (workId, no) => store.sessionStartSha(workId, no),
    });

    // Session one: from the work's base, so its own one commit and one file are its record.
    const first = endedSession();
    expect(record({ work, session: first, adapter: "loop", kind: "start-work" })).toMatchObject({ commits: 1, filesChanged: 1 });
    store.recordStop({
      sessionId: first.sessionId, workId: WORK, adapter: "loop", stopCause: "done", cessation: "proven",
      cessationCheck: null, head: CHECKPOINT, status: "", evidence: "unavailable", trusted: true, interrupted: false,
    });

    // Session two: from session one's checkpoint, so it reports its own (empty) change set, not session one's again.
    const second = endedSession(WORK, "loop", "c2", 30_000);
    expect(record({ work, session: second, adapter: "loop", kind: "revise" })).toMatchObject({ commits: 0, filesChanged: 0 });
  });

  test("a session after an untrusted checkpoint reports unknown tree facts, never the whole work's", () => {
    const work = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, config: loadWorkConfig({}), workId: WORK }).work;
    const record = createSessionTelemetryRecorder({
      store, read: tree(), baseSha: () => "b".repeat(40),
      sessionStart: (workId, no) => store.sessionStartSha(workId, no),
    });

    const first = endedSession();
    // No trusted checkpoint: the host cannot say where session two started, so it says nothing.
    store.recordStop({
      sessionId: first.sessionId, workId: WORK, adapter: "loop", stopCause: "done", cessation: "proven",
      cessationCheck: null, head: "c".repeat(40), status: "", evidence: "unavailable", trusted: false, interrupted: false,
    });
    expect(record({ work, session: first, adapter: "loop", kind: "start-work" })).toMatchObject({ commits: 2, filesChanged: 2 });

    const second = endedSession(WORK, "loop", "c2", 30_000);
    expect(record({ work, session: second, adapter: "loop", kind: "revise" })).toMatchObject({ commits: null, filesChanged: null });
  });

  test("a session ending twice still leaves one record, and the record is read back unchanged", async () => {
    const record = createSessionTelemetryRecorder({ store });
    const work = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, config: loadWorkConfig({}), workId: WORK }).work;
    const reserved = store.reserveSession(WORK, { jobId: "j", claimId: "c1" }, "loop");
    if (!reserved.ok) throw new Error(reserved.reason);
    store.closeSession(reserved.session.sessionId, { iterations: 2, execMs: 1, stopCause: "done" });
    const session = store.getSession(reserved.session.sessionId)!;
    const first = record({ work, session, adapter: "loop", kind: "start-work" });
    const second = record({ work, session, adapter: "loop", kind: "start-work" });
    expect(second).toEqual(first!);
    expect(telemetryOf()).toHaveLength(1);
    // No cost ledger here: an unobserved fact is null, never a guess.
    expect(store.getSessionTelemetry(session.sessionId)!.modelMs).toBeNull();
  });

  test("a pull request the work records marks the ended session that published it, opened then updated", () => {
    const work = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, config: loadWorkConfig({}), workId: WORK }).work;
    const record = createSessionTelemetryRecorder({ store });
    const reserved = store.reserveSession(WORK, { jobId: "j", claimId: "c1" }, "loop");
    if (!reserved.ok) throw new Error(reserved.reason);
    store.closeSession(reserved.session.sessionId, { iterations: 1, execMs: 1, stopCause: "done" });
    record({ work, session: store.getSession(reserved.session.sessionId)!, adapter: "loop", kind: "start-work" });

    store.recordPullRequest(WORK, { number: 12, head: HEAD, url: "https://github.com/rfcclub/anima/pull/12" });
    expect(store.getSessionTelemetry(reserved.session.sessionId)).toMatchObject({ openedPr: true, updatedPr: false });
    store.recordPullRequest(WORK, { number: 12, head: "b".repeat(40), url: "https://github.com/rfcclub/anima/pull/12" });
    expect(store.getSessionTelemetry(reserved.session.sessionId)).toMatchObject({ openedPr: true, updatedPr: true });
  });

  test("a new pull request after a recovery is opened, not updated", () => {
    const work = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, config: loadWorkConfig({}), workId: WORK }).work;
    const record = createSessionTelemetryRecorder({ store });
    store.recordPullRequest(WORK, { number: 12, head: HEAD, url: "https://github.com/rfcclub/anima/pull/12" });
    const reserved = store.reserveSession(WORK, { jobId: "j", claimId: "c1" }, "loop");
    if (!reserved.ok) throw new Error(reserved.reason);
    store.closeSession(reserved.session.sessionId, { iterations: 1, execMs: 1, stopCause: "done" });
    record({ work, session: store.getSession(reserved.session.sessionId)!, adapter: "loop", kind: "start-work" });

    store.recordPullRequest(WORK, { number: 13, head: HEAD, url: "https://github.com/rfcclub/anima/pull/13" });
    expect(store.getSessionTelemetry(reserved.session.sessionId)).toMatchObject({ openedPr: true, updatedPr: false });
  });

  test("marking an update alone never raises the opened flag", () => {
    const work = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, config: loadWorkConfig({}), workId: WORK }).work;
    const record = createSessionTelemetryRecorder({ store });
    const reserved = store.reserveSession(WORK, { jobId: "j", claimId: "c1" }, "loop");
    if (!reserved.ok) throw new Error(reserved.reason);
    store.closeSession(reserved.session.sessionId, { iterations: 1, execMs: 1, stopCause: "done" });
    record({ work, session: store.getSession(reserved.session.sessionId)!, adapter: "loop", kind: "start-work" });

    expect(store.markSessionPullRequest(reserved.session.sessionId, "updated")).toBe(true);
    expect(store.getSessionTelemetry(reserved.session.sessionId)).toMatchObject({ openedPr: false, updatedPr: true });
  });
});

describe("a telemetry failure never changes the session (AC-4)", () => {
  test("a cost read that throws is logged, the session still closes, and the record keeps its nulls", async () => {
    const logs: string[] = [];
    const record = createSessionTelemetryRecorder({
      store, readCost: () => { throw new Error("cost database is locked"); },
      log: (level, message) => logs.push(`${level} ${message}`),
    });
    await runOnce(new ScriptedExecutor(), new FakeJobs(), { recordSessionTelemetry: (input) => record(input as never) });

    const rows = telemetryOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ stopCause: "done", modelMs: null, modelCalls: null, costUsd: null });
    // The session's own result is untouched: it closed done, and the work moved on exactly as it would without telemetry.
    expect(store.listSessions(WORK).map((s) => s.stopCause)).toEqual(["done"]);
    expect(logs.some((line) => line.startsWith("error work session cost could not be read"))).toBe(true);
  });

  test("a telemetry write that fails is logged and the session result is unchanged", async () => {
    const logs: string[] = [];
    await runOnce(new ScriptedExecutor(), new FakeJobs(), {
      recordSessionTelemetry: () => { throw new Error("telemetry table is gone"); },
      log: (level, message) => logs.push(`${level} ${message}`),
    });
    // The session closed normally and the work moved on exactly as it would have without telemetry.
    expect(store.listSessions(WORK).map((s) => s.stopCause)).toEqual(["done"]);
    expect(telemetryOf()).toEqual([]);
    expect(logs.some((line) => line.startsWith("error work session telemetry failed"))).toBe(true);
  });

  test("a store write that refuses returns false and never throws into the session", () => {
    const record = createSessionTelemetryRecorder({
      store: { getSessionTelemetry: () => null, recordSessionTelemetry: () => false } as never,
      log: () => {},
    });
    const work = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, config: loadWorkConfig({}), workId: WORK }).work;
    const reserved = store.reserveSession(WORK, { jobId: "j", claimId: "c1" }, "loop");
    if (!reserved.ok) throw new Error(reserved.reason);
    store.closeSession(reserved.session.sessionId, { iterations: 1, execMs: 1, stopCause: "done" });
    expect(record({ work, session: store.getSession(reserved.session.sessionId)!, adapter: "loop", kind: "start-work" })).toBeNull();
  });

  test("a record for a session or work that does not exist is refused by the foreign key, not thrown", () => {
    const orphan: SessionTelemetry = {
      sessionId: "s-missing", workId: "w-missing", no: 1, author: "finn", adapter: "low", model: "m", kind: "start-work",
      at: new Date(clock).toISOString(), wallMs: 1, modelMs: null, modelCalls: null, inputTokens: null, outputTokens: null,
      cacheReadTokens: null, cacheWriteTokens: null, costUsd: null, iterations: 1, stopCause: "done",
      commits: null, filesChanged: null, testsRun: null, testsPassed: null, openedPr: false, updatedPr: false,
    };
    expect(store.recordSessionTelemetry(orphan)).toBe(false);
    expect(store.getSessionTelemetry("s-missing")).toBeNull();
  });
});

describe("a work leaves one current outcome record (AC-2)", () => {
  const session = (over: Partial<SessionTelemetry> = {}): SessionTelemetry => ({
    sessionId: `s-${Math.random()}`, workId: WORK, no: 1, author: "finn", adapter: "loop", model: "agnes-3.0-flash",
    kind: "start-work", at: new Date(clock).toISOString(), wallMs: 60_000, modelMs: 1000, modelCalls: 2,
    inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.5, iterations: 2,
    stopCause: "done", commits: 1, filesChanged: 1, testsRun: null, testsPassed: null, openedPr: false, updatedPr: false,
    ...over,
  });

  test("no outcome while the work runs, exactly one once it ends", async () => {
    const record = createSessionTelemetryRecorder({ store });
    store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, config: loadWorkConfig({}), workId: WORK });
    expect(store.listOutcomeTelemetry()).toEqual([]);
    expect(store.getOutcomeTelemetry(WORK)).toBeNull();

    await runOnce(new ScriptedExecutor(), new FakeJobs(), { recordSessionTelemetry: (input) => record(input as never) });
    // The session ended done with no verified pull request, so the work itself ended blocked: one outcome, with its reason.
    const blockedRows = store.listOutcomeTelemetry();
    expect(blockedRows).toHaveLength(1);
    expect(blockedRows[0]).toMatchObject({ workId: WORK, state: "blocked", reason: "no verified pull request", sessions: 1 });

    store.setState(WORK, "accepted");
    const rows = store.listOutcomeTelemetry();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ workId: WORK, author: "finn", state: "accepted", sessions: 1, reviewRounds: 0 });
  });

  test("the accepted outcome is stamped at the acceptance event, not at a later transition", () => {
    // The reconciler records the acceptance event and then moves the work to accepted. The wait the report measures
    // ends at that event, never at whatever transition happens to be the latest one when the row is written.
    store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, config: loadWorkConfig({}), workId: WORK });
    const created = clock;
    clock += 5 * 60_000;
    store.recordPullRequest(WORK, { number: 12, head: HEAD, url: "https://example.test/pr/12" });
    clock += 10 * 60_000;
    const acceptedAt = new Date(clock).toISOString();
    store.appendEvent(WORK, "accepted", { number: 12, head: HEAD, approvals: ["pia"] });
    clock += 60_000;
    store.setState(WORK, "accepted");

    const outcome = store.getOutcomeTelemetry(WORK)!;
    expect(outcome.state).toBe("accepted");
    expect(outcome.at).toBe(acceptedAt);
    expect(outcome.approvalToMergeMs).toBe(Date.parse(acceptedAt) - created);
  });

  test("blocked, then recovered, then accepted keeps the accepted outcome with current totals", () => {
    const work = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, config: loadWorkConfig({}), workId: WORK }).work;
    expect(work.state).toBe("queued");
    expect(store.recordSessionTelemetry(session({ sessionId: endedSession().sessionId }))).toBe(true);
    store.setState(WORK, "blocked", "approval changed: the issue body differs from what was approved\nmore detail here");
    const blocked = store.getOutcomeTelemetry(WORK)!;
    expect(blocked.state).toBe("blocked");
    expect(blocked.reason).toBe("approval changed");
    expect(blocked.sessions).toBe(1);

    // Recovery: the work goes back to a runnable state and spends one more session. Its blocked snapshot is stale the
    // moment it runs again, so nothing claims the work has ended while it is in fact still going.
    store.setState(WORK, "checkpointed");
    expect(store.getOutcomeTelemetry(WORK)).toBeNull();
    expect(store.recordSessionTelemetry(session({ sessionId: endedSession(WORK, "loop", "c2", 30_000).sessionId, no: 2, wallMs: 30_000, costUsd: 0.25 }))).toBe(true);
    store.setState(WORK, "accepted");

    const rows = store.listOutcomeTelemetry();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state: "accepted", reason: null, sessions: 2, wallMs: 90_000 });
    expect(rows[0]!.costUsd).toBeCloseTo(0.75, 6);
  });

  test("a work that recovers from blocked is not reported blocked while it runs again", () => {
    store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, config: loadWorkConfig({}), workId: WORK });
    expect(store.recordSessionTelemetry(session({ sessionId: endedSession().sessionId }))).toBe(true);
    store.setState(WORK, "blocked", "approval changed");
    expect(store.getOutcomeTelemetry(WORK)!.state).toBe("blocked");
    expect(readLaneReport(dbPath).outcomes.blocked).toBe(1);

    // Recovery through the state choke point: the work is in review again, so the blocked snapshot no longer holds.
    store.setState(WORK, "in-review");
    expect(store.getOutcomeTelemetry(WORK)).toBeNull();
    expect(store.listOutcomeTelemetry()).toEqual([]);
    expect(readLaneReport(dbPath).outcomes.blocked).toBe(0);
  });

  test("a limit continuation and a new session each drop the stale blocked outcome too", () => {
    // Two direct state updates bypass `setState`: a limit continuation and a session reservation. Both put the work
    // back to runnable, so a blocked outcome left behind must go as well.
    store.createWork({
      repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, workId: WORK,
      config: loadWorkConfig({ caps: { sessionWallMs: 1000 } }),
    });
    const reserved = store.reserveSession(WORK, { jobId: "j", claimId: "c1" }, "loop");
    if (!reserved.ok) throw new Error(reserved.reason);
    store.closeSession(reserved.session.sessionId, { iterations: 1, execMs: 1000, stopCause: "deadline" });
    store.recordStop({
      sessionId: reserved.session.sessionId, workId: WORK, adapter: "loop", stopCause: "deadline", cessation: "proven",
      cessationCheck: null, head: HEAD, status: "", evidence: "unavailable", trusted: true, interrupted: false,
    });
    store.setState(WORK, "blocked", "execution time limit reached");
    const spent = store.getWork(WORK)!;
    expect(store.getOutcomeTelemetry(WORK)!.state).toBe("blocked");

    const continued = store.continueAfterLimit({
      workId: WORK, root: spent.root, generation: spent.generation, sessionId: reserved.session.sessionId,
      jobType: "start-work", state: "blocked",
    });
    expect(continued!.state).toBe("checkpointed");
    expect(store.getOutcomeTelemetry(WORK)).toBeNull();
    expect(readLaneReport(dbPath).outcomes.blocked).toBe(0);

    // The next reservation is a fresh run of the same work: still no stale outcome while it runs.
    expect(store.reserveSession(WORK, { jobId: "j3", claimId: "c3" }, "loop").ok).toBe(true);
    expect(store.getOutcomeTelemetry(WORK)).toBeNull();
  });

  test("a session whose telemetry write failed still counts, with its cost from the cost ledger", () => {
    store.close();
    // The cost ledger knows both sessions; the work store knows both sessions too, but only one telemetry row exists.
    const costDb = new TokenLedger(new Database(costPath));
    for (const [sessionNo, latencyMs] of [[1, 1000], [2, 500]] as const) {
      costDb.recordCall({
        callId: `c${sessionNo}`, agentId: "finn", sessionId: "s", backend: "claude",
        startedAt: "2026-01-01T00:00:00.000Z", latencyMs, status: "ok", coverage: "complete",
        details: [{ model: "claude-sonnet-4-6", inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 }],
        work: { workId: WORK, jobId: "j", claimId: "c", sessionNo },
      });
    }
    store = WorkStore.open(dbPath, {
      rootBase: root, now: () => clock, readSessionCost: sessionCostReader(costPath, () => PRICES),
    });
    store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, config: loadWorkConfig({}), workId: WORK });
    // Session one keeps its telemetry row (with its cost); session two's row never landed.
    expect(store.recordSessionTelemetry(session({ sessionId: endedSession().sessionId, costUsd: 0.5 }))).toBe(true);
    endedSession(WORK, "loop", "c2", 30_000);
    expect(store.listSessionTelemetry({})).toHaveLength(1);

    store.setState(WORK, "accepted");
    const outcome = store.getOutcomeTelemetry(WORK)!;
    // Both sessions are counted and both walls are summed, from the session ledger alone.
    expect(outcome).toMatchObject({ sessions: 2, wallMs: 90_000 });
    // The missing row's cost comes from the cost ledger instead of being dropped: 1000 in / 100 out at the fixed prices.
    expect(outcome.costUsd).toBeCloseTo(0.5 + 0.0045, 6);
  });

  test("a work whose pull request is closed without merge leaves one closed outcome record", () => {
    store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, config: loadWorkConfig({}), workId: WORK });
    expect(store.recordSessionTelemetry(session({ sessionId: endedSession().sessionId }))).toBe(true);
    expect(store.recordClosedOutcome(WORK, "pull request #12 closed without merge")).toBe(true);

    const rows = store.listOutcomeTelemetry();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      workId: WORK, author: "finn", state: "closed", reason: "pull request closed without merge",
      sessions: 1, wallMs: 60_000, approvalToMergeMs: null,
    });
    expect(rows[0]!.costUsd).toBeCloseTo(0.5, 6);
    // The closure counts as an ended work in the lane report, not as a work that never ended.
    const report = readLaneReport(dbPath);
    expect(report.outcomes).toMatchObject({ accepted: 0, blocked: 0, closed: 1 });
    expect(report.perAuthor.find((a) => a.key === "finn")!.works).toBe(1);
  });

  test("a work that recovers from a closed pull request is no longer reported closed", () => {
    store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, config: loadWorkConfig({}), workId: WORK });
    store.setState(WORK, "blocked", "pull request closed without merge");
    expect(store.recordClosedOutcome(WORK, "pull request closed without merge")).toBe(true);
    expect(store.getOutcomeTelemetry(WORK)).toMatchObject({ state: "closed" });
    store.setState(WORK, "running");
    expect(store.getOutcomeTelemetry(WORK)).toBeNull();
  });

  test("an outcome record that cannot be written is logged and the work transition stands", () => {
    // A work store whose outcome table refuses every write: the failure must leave a diagnostic, not vanish.
    store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, config: loadWorkConfig({}), workId: WORK });
    store.close();
    const raw = new Database(dbPath);
    raw.run("CREATE TRIGGER refuse_outcomes BEFORE INSERT ON work_outcomes BEGIN SELECT RAISE(ABORT, 'outcome write refused'); END");
    raw.run("CREATE TRIGGER refuse_outcome_updates BEFORE UPDATE ON work_outcomes BEGIN SELECT RAISE(ABORT, 'outcome write refused'); END");
    raw.close();
    const logs: string[] = [];
    store = WorkStore.open(dbPath, {
      rootBase: root, now: () => clock, log: (level, message) => logs.push(`${level} ${message}`),
    });

    // The transition is unchanged: the work is accepted and its state event is written.
    store.setState(WORK, "accepted");
    expect(store.getWork(WORK)!.state).toBe("accepted");
    expect(store.listEvents(WORK).some((e) => e.kind === "state")).toBe(true);
    expect(store.getOutcomeTelemetry(WORK)).toBeNull();
    expect(logs).toContain("error work outcome telemetry could not be written");

    // The closed-outcome path reports the failure to its caller and logs it too.
    expect(store.recordClosedOutcome(WORK, "pull request closed without merge")).toBe(false);
    expect(logs.filter((line) => line === "error work outcome telemetry could not be written")).toHaveLength(2);
  });

  test("a blocked reason is a bounded code, never raw error or model text", () => {
    const work = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, config: loadWorkConfig({}), workId: WORK }).work;
    const long = `session executor failed: ${"x".repeat(400)}`;
    store.setState(work.workId, "blocked", long);
    const reason = store.getOutcomeTelemetry(work.workId)!.reason!;
    expect(reason).toBe("session executor failed");
    expect(reason.length).toBeLessThanOrEqual(60);
    expect(reason).not.toContain("xxx");
    expect(boundedReason("Approval Changed: whatever came after")).toBe("approval changed");
    expect(boundedReason("a model wrote this free text with sk-secret")).toBeNull();
    expect(boundedReason("")).toBeNull();
    expect(boundedReason(null)).toBeNull();
  });
});

describe("the lane report aggregates the stored records (AC-3)", () => {
  test("per adapter, per author and per model, over a chosen window", () => {
    const row = (over: Partial<SessionTelemetry>): SessionTelemetry => ({
      sessionId: `s-${Math.random()}`, workId: WORK, no: 1, author: "finn", adapter: "loop", model: "agnes-3.0-flash",
      kind: "start-work", at: "2026-06-01T00:00:00.000Z", wallMs: 60_000, modelMs: 1000, modelCalls: 2,
      inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01, iterations: 1,
      stopCause: "done", commits: 1, filesChanged: 1, testsRun: null, testsPassed: null, openedPr: false, updatedPr: false,
      ...over,
    });
    store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, config: loadWorkConfig({}), workId: WORK });
    store.createWork({ repo: "rfcclub/anima", issue: 8, approvedDigest: DIGEST, config: loadWorkConfig({}), workId: "wother000000" });
    const stored = [
      row({ sessionId: endedSession().sessionId }),
      row({ sessionId: endedSession(WORK, "low").sessionId, adapter: "low", stopCause: "deadline", costUsd: 0.02, inputTokens: 500 }),
      row({ sessionId: endedSession("wother000000").sessionId, author: "cleo", model: "claude-sonnet-4-6", workId: "wother000000" }),
    ];
    for (const record of stored) expect(store.recordSessionTelemetry(record)).toBe(true);
    store.setState(WORK, "accepted");

    const report = readLaneReport(dbPath);
    expect(report.perAdapter.map((a) => [a.key, a.sessions])).toEqual([["loop", 2], ["low", 1]]);
    expect(report.perAuthor.map((a) => [a.key, a.sessions])).toEqual([["finn", 2], ["cleo", 1]]);
    expect(report.perModel.map((a) => [a.key, a.sessions])).toEqual([["agnes-3.0-flash", 2], ["claude-sonnet-4-6", 1]]);

    const low = report.perAdapter.find((a) => a.key === "low")!;
    expect(low).toMatchObject({ sessions: 1, works: 1, wallMs: 60_000, modelCalls: 2, inputTokens: 500, costUsd: 0.02, deadlineShare: 1 });
    expect(low.stopCauses).toEqual({ deadline: 1 });
    const loop = report.perAdapter.find((a) => a.key === "loop")!;
    // Both loop rows cost 0.01 each; the third row is loop too but another work and author.
    expect(loop).toMatchObject({ sessions: 2, wallMs: 120_000, costUsd: 0.02, deadlineShare: 0, works: 2 });
    // Two sessions ran on the one accepted work; the third row belongs to a work that has not ended.
    expect(report.outcomes).toMatchObject({ accepted: 1, blocked: 0, closed: 0, sessionsPerAcceptedWork: 2, meanReviewRounds: 0 });

    // The window selects stored rows; a boundary outside every record is an empty report.
    const later = readLaneReport(dbPath, { since: "2026-07-01" });
    expect([later.perAdapter, later.perAuthor, later.perModel, later.outcomes.accepted]).toEqual([[], [], [], 0]);
    expect(() => readLaneReport(dbPath, { since: "not a date" })).toThrow(RangeError);
  });

  test("a row whose stop cause is missing is counted as an unknown non-deadline row, not dropped", () => {
    // A record written before the stop cause was known, or read back from a row that lost it: the row still counts in
    // the denominator and its cause is the enumerated `unknown`, never the string "undefined".
    const base: SessionTelemetry = {
      sessionId: "s1", workId: WORK, no: 1, author: "finn", adapter: "loop", model: "agnes-3.0-flash",
      kind: "start-work", at: "2026-06-01T00:00:00.000Z", wallMs: 60_000, modelMs: null, modelCalls: null,
      inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, costUsd: null, iterations: 1,
      stopCause: "deadline", commits: null, filesChanged: null, testsRun: null, testsPassed: null,
      openedPr: false, updatedPr: false,
    };
    const report = buildLaneReport(
      [base, { ...base, sessionId: "s2", stopCause: undefined as unknown as string }],
      [],
    );
    const loop = report.perAdapter.find((a) => a.key === "loop")!;
    expect(loop.sessions).toBe(2);
    expect(loop.stopCauses).toEqual({ deadline: 1, unknown: 1 });
    expect(loop.deadlineShare).toBe(0.5);
  });

  test("the report is a pure aggregation of the records it is given, and prefers no rows over guesses", () => {
    expect(buildLaneReport([], [], {})).toEqual({
      window: {}, perAdapter: [], perAuthor: [], perModel: [],
      outcomes: {
        accepted: 0, blocked: 0, closed: 0, sessionsPerAcceptedWork: null,
        meanApprovalToPrMs: null, meanApprovalToMergeMs: null, meanReviewRounds: null,
      },
    });
  });
});

describe("the lane report with nothing recorded", () => {
  test("a database without telemetry tables is an empty report, never an error", () => {
    const fresh = join(root, "empty.db");
    const db = new Database(fresh);
    db.run("CREATE TABLE unrelated (x INTEGER)");
    db.close();
    const report = readLaneReport(fresh);
    expect(report.perAdapter).toEqual([]);
    expect(report.outcomes.accepted).toBe(0);
    expect(readLaneReport(join(root, "absent.db")).perAuthor).toEqual([]);
  });

  test("a lease-lost session still records what it did", async () => {
    const record = createSessionTelemetryRecorder({ store });
    const jobs = new FakeJobs();
    jobs.heartbeatError = new LeaseLostError(409, "lease-lost");
    await runOnce(new ScriptedExecutor(), jobs, { recordSessionTelemetry: (input) => record(input as never) });
    const rows = telemetryOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.stopCause).toBe("done");
  });
});

describe("a session's cost is unknown when the ledger is not complete (AC-1, AC-3)", () => {
  const call = (l: TokenLedger, callId: string, coverage: "complete" | "partial" | "unknown", latencyMs: number, details: unknown[] = []) =>
    l.recordCall({
      callId, agentId: "finn", sessionId: "s", backend: "claude", startedAt: "2026-01-01T00:00:00.000Z",
      latencyMs, status: "ok", coverage, details: details as never,
      work: { workId: WORK, jobId: "job-1", claimId: "claim-1", sessionNo: 1 },
    });
  const detail = { model: "claude-sonnet-4-6", inputTokens: 400, outputTokens: 80, cacheReadTokens: 0, cacheWriteTokens: 0 };

  test("a call with unknown coverage and no usage rows makes the session total unknown, never zero", () => {
    const l = new TokenLedger(new Database(costPath));
    call(l, "u1", "unknown", 700);
    const cost = sessionCostReader(costPath, () => PRICES)(WORK, 1)!;
    // The latency column still measures the call; what it used was never reported.
    expect(cost).toMatchObject({ complete: false, modelCalls: 1, modelMs: 700 });
    expect(cost.inputTokens).toBeNull();
    expect(cost.outputTokens).toBeNull();
    expect(cost.costUsd).toBeNull();
  });

  test("a mixed session is not a subtotal of its complete calls", () => {
    const l = new TokenLedger(new Database(costPath));
    call(l, "c1", "complete", 1000, [detail]);
    call(l, "p2", "partial", 500, [detail]);
    const cost = sessionCostReader(costPath, () => PRICES)(WORK, 1)!;
    expect(cost.complete).toBe(false);
    expect(cost.modelCalls).toBe(2);
    expect(cost.inputTokens).toBeNull();
    expect(cost.costUsd).toBeNull();
  });

  test("a call marked complete that left no usage row is still unknown, never a measured zero", () => {
    const l = new TokenLedger(new Database(costPath));
    // `complete` says the ledger settled the call; with no detail row, what it used was still never observed.
    call(l, "c1", "complete", 900, []);
    const cost = sessionCostReader(costPath, () => PRICES)(WORK, 1)!;
    expect(cost).toMatchObject({ complete: false, modelCalls: 1, modelMs: 900, costUsd: null });
    expect(cost.inputTokens).toBeNull();
    expect(cost.outputTokens).toBeNull();
  });

  test("a complete call whose usage row holds a NULL count is unknown, not zero", () => {
    const l = new TokenLedger(new Database(costPath));
    call(l, "c1", "complete", 900, [{ ...detail, cacheReadTokens: null }]);
    const cost = sessionCostReader(costPath, () => PRICES)(WORK, 1)!;
    expect(cost.complete).toBe(false);
    expect(cost.cacheReadTokens).toBeNull();
    expect(cost.costUsd).toBeNull();
  });

  test("a complete ledger reports complete totals, so an observed zero stays an observed zero", () => {
    ledger();
    expect(sessionCostReader(costPath, () => PRICES)(WORK, 1)).toMatchObject({
      complete: true, modelCalls: 2, inputTokens: 800, outputTokens: 160,
    });
  });

  test("an incomplete session records null tokens and cost, and the report says its cost is unknown", () => {
    const l = new TokenLedger(new Database(costPath));
    call(l, "u1", "unknown", 700);
    store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, config: loadWorkConfig({}), workId: WORK });
    const record = createSessionTelemetryRecorder({ store, readCost: sessionCostReader(costPath, () => PRICES) });
    const ended = endedSession();
    const row = record({ work: store.getWork(WORK)!, session: ended, adapter: "loop", kind: "start-work" })!;
    expect(row).toMatchObject({ modelCalls: 1, modelMs: 700, inputTokens: null, outputTokens: null, costUsd: null });
    expect(store.getSessionTelemetry(ended.sessionId)!.costUsd).toBeNull();

    const report = buildLaneReport([store.getSessionTelemetry(ended.sessionId)!], []);
    const loop = report.perAdapter[0]!;
    expect(loop.unknownCostSessions).toBe(1);
    // A report never presents an unmeasured session as a definite zero.
    expect(formatLaneReport(report)).toContain("cost unknown (1 session without a complete ledger)");
    expect(formatLaneReport(report)).not.toContain("$0.0000");
  });

  test("a group whose usage is incomplete does not print a subtotal of tokens as the group's total", () => {
    const l = new TokenLedger(new Database(costPath));
    call(l, "c1", "complete", 1000, [detail]);
    call(l, "u2", "unknown", 500);
    store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, config: loadWorkConfig({}), workId: WORK });
    const record = createSessionTelemetryRecorder({ store, readCost: sessionCostReader(costPath, () => PRICES) });
    const first = endedSession();
    record({ work: store.getWork(WORK)!, session: first, adapter: "loop", kind: "start-work" });
    const report = buildLaneReport([store.getSessionTelemetry(first.sessionId)!], []);
    const text = formatLaneReport(report);
    // The one measured call's 400/80 is not the group's usage: the other call never reported what it used.
    expect(text).not.toContain("400 in / 80 out tokens");
    expect(text).toContain("tokens unknown (1 session without complete usage)");
    // The structured aggregate withholds the totals too, so a JSON consumer cannot read a subtotal as definite.
    expect(report.perAdapter[0]).toMatchObject({
      sessions: 1, unknownCostSessions: 1, inputTokens: null, outputTokens: null, costUsd: null,
    });
  });

  test("a group with a session lacking model time states no model total", () => {
    store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, config: loadWorkConfig({}), workId: WORK });
    const record = createSessionTelemetryRecorder({ store, readCost: sessionCostReader(costPath, () => PRICES) });
    const ended = endedSession();
    record({ work: store.getWork(WORK)!, session: ended, adapter: "loop", kind: "start-work" });
    const row = { ...store.getSessionTelemetry(ended.sessionId)!, modelMs: null, modelCalls: null };
    const report = buildLaneReport([row], []);
    expect(report.perAdapter[0]).toMatchObject({ modelMs: null, modelCalls: null });
    expect(formatLaneReport(report)).toContain("model time unknown");
  });

  test("a group with a complete ledger still prints its measured cost", () => {
    ledger();
    store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, config: loadWorkConfig({}), workId: WORK });
    const record = createSessionTelemetryRecorder({ store, readCost: sessionCostReader(costPath, () => PRICES) });
    const ended = endedSession();
    record({ work: store.getWork(WORK)!, session: ended, adapter: "loop", kind: "start-work" });
    const report = buildLaneReport([store.getSessionTelemetry(ended.sessionId)!], []);
    expect(report.perAdapter[0]!.unknownCostSessions).toBe(0);
    expect(formatLaneReport(report)).toContain("$0.0048");
  });
});
