/**
 * work-provided-lane (anima #741): a work belongs to one lane kind.
 *
 * A fake external claimer runs a provided session with its own tokens through the host's provided-session seam; the
 * host records its checkpoints, keeps the lease and hands the work back at the last checkpoint. Nothing here runs a
 * model, reads GitHub or touches the network.
 */

import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MeshJobConsumer, type GitHubReader, type JobsPort } from "../../src/mesh-jobs/consumer";
import { LeaseLostError, type MeshClaim, type MeshJob, type MeshJobReport } from "../../src/mesh-jobs/client";
import { WorkStore } from "../../src/work/store";
import {
  createWorkHandler,
  type ProvidedCapability,
  type ProvidedSessionEnd,
  type ProvidedCheckpointResult,
  type ProvidedSessionInput,
  type SessionExecutor,
} from "../../src/work/consumer";
import { issueDigest12 } from "../../src/work/approval";
import { loadWorkConfig } from "../../src/work/config";
import { laneMismatch, parseProvidedCaps } from "../../src/work/lane";
import { approvedSnapshot } from "../helpers/approved-issue";

const BODY = "Provided lane intent";
const DIGEST = issueDigest12(BODY);
const REF = `wabc1234ef0.${DIGEST}`;
const HEAD_1 = "1".repeat(40);
const HEAD_2 = "2".repeat(40);

let root: string;
let store: WorkStore;
let clock: number;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "work-provided-")));
  store = WorkStore.open(":memory:", { rootBase: root });
  clock = 1_000_000;
});
afterEach(() => store.close());

function workJob(over: Partial<MeshJob> = {}): MeshJob {
  return {
    id: "job-1", enqueuer: "owner@mesh", type: "start-work", target: { repo: "rfcclub/anima", kind: "issue", number: 7 },
    slots: 1, expiresAt: clock + 86_400_000, state: "queued", createdAt: clock, workRef: REF, ...over,
  } as MeshJob;
}

class FakeJobs implements JobsPort {
  queued: MeshJob[] = [];
  claimsMade: MeshClaim[] = [];
  released: string[] = [];
  reports: Array<{ claimId: string; report: MeshJobReport }> = [];
  heartbeats = 0;
  heartbeatError: Error | null = null;
  jobsById = new Map<string, MeshJob>();
  async pending() { return this.queued.length; }
  async claim() {
    const job = this.queued.shift();
    if (!job) return null;
    this.jobsById.set(job.id, job);
    const claim = { id: `c-${job.id}-${this.claimsMade.length + 1}`, jobId: job.id, worker: "x", state: "active" as const, leaseExpiresAt: clock + 1000, evidenceRef: null };
    this.claimsMade.push(claim);
    return claim;
  }
  async getJob(jobId: string) { return this.jobsById.get(jobId)!; }
  async heartbeat(claimId: string) {
    this.heartbeats += 1;
    if (this.heartbeatError) throw this.heartbeatError;
    return { id: claimId } as MeshClaim;
  }
  async report(claimId: string, report: MeshJobReport) { this.reports.push({ claimId, report }); return { id: claimId } as MeshClaim; }
  async release(claimId: string) { this.released.push(claimId); return { id: claimId } as MeshClaim; }
}

const github: GitHubReader = {
  async pullRequest() { return { headSha: HEAD_2, state: "open", merged: false, title: "PR", body: "", author: "author" }; },
  async diff() { throw new Error("not used"); },
  async issue() { return { title: "t", body: BODY }; },
  // These lanes are about a provided claimer carrying an approved work, so the snapshot carries the approval evidence
  // for exactly the title and body the reader serves above (rfcclub/anima#780). The gate's own refusals live in
  // intent-approval-claim.test.ts; a reader without a snapshot would fail the claim closed before any session starts.
  async issueState() { return approvedSnapshot("t", BODY); },
  async reviews() { return []; },
};

/** An in-process executor that must never run: a provided work never starts one. */
class UnusedExecutor implements SessionExecutor {
  runs = 0;
  ready() { return { ok: true as const }; }
  async runSession(): Promise<never> { this.runs += 1; throw new Error("a provided work must not run an in-process session"); }
}

function capability(): ProvidedCapability {
  return { socketPath: join(root, "broker.sock"), token: "capability-token", close: async () => {} };
}

/**
 * A fake external claimer: it checkpoints twice, then ends with the given cause. On the second visit (another
 * claimer continuing the work) it sees the previous checkpoint and finishes.
 */
function fakeClaimer(script: Array<Partial<ProvidedSessionEnd>>): { runner: (input: ProvidedSessionInput) => Promise<ProvidedSessionEnd>; inputs: ProvidedSessionInput[] } {
  const inputs: ProvidedSessionInput[] = [];
  return {
    inputs,
    async runner(input) {
      inputs.push(input);
      const step = script.shift();
      if (!step) return { cause: "done" };
      return step as ProvidedSessionEnd;
    },
  };
}

function build(over: {
  agent?: string;
  jobs?: FakeJobs;
  runner?: (input: ProvidedSessionInput) => Promise<ProvidedSessionEnd>;
  evidence?: () => Promise<{ ok: true; url: string } | { ok: false; reason: string }>;
  providedClaimers?: string[];
  caps?: { maxSilentMs?: number; maxSessionsPerWork?: number };
  executor?: UnusedExecutor;
  /** The host-side checkpoint: returns the head it pushed and verified, or refuses. Defaults to a verified push. */
  publish?: (note: string, signal: AbortSignal) => Promise<ProvidedCheckpointResult>;
  stopGraceMs?: number;
} = {}) {
  const jobs = over.jobs ?? new FakeJobs();
  const executor = over.executor ?? new UnusedExecutor();
  let pushed = 0;
  const publish = over.publish ?? (async (note: string) => {
    pushed += 1;
    return { ok: true as const, head: (pushed === 1 ? HEAD_1 : HEAD_2) };
  });
  const handler = createWorkHandler({
    store, executor, github, heartbeatMs: 10, now: () => clock, heartbeatTimeoutMs: 30,
    providedClaimers: over.providedClaimers ?? ["guest"],
    providedCaps: parseProvidedCaps({
      checkpointEveryMs: 1000, maxSilentMs: over.caps?.maxSilentMs ?? 60_000,
      maxSessionsPerWork: over.caps?.maxSessionsPerWork ?? 3,
    }),
    providedSession: over.runner ?? fakeClaimer([]).runner,
    providedCapability: async () => capability(),
    providedCheckpoint: async (input) => publish(input.note, input.signal),
    providedStopGraceMs: over.stopGraceMs ?? 60,
    collectEvidence: over.evidence ?? (async () => ({ ok: true, url: "https://github.com/rfcclub/anima/pull/12" })),
    config: loadWorkConfig({}),
  });
  const consumer = new MeshJobConsumer({
    workers: [{ agent: over.agent ?? "guest", jobs }], github,
    heartbeatMs: 10, turnTimeoutMs: 1000, now: () => clock, work: handler, releaseBackoffMs: 0,
    runTurn: async () => { throw new Error("review path not used"); },
  });
  return { jobs, consumer, executor };
}

function providedWork(over: { workId?: string; state?: "queued" | "blocked" } = {}) {
  const created = store.createWork({
    repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, config: loadWorkConfig({}),
    workId: over.workId ?? "wabc1234ef0", lane: "provided",
  });
  if (over.state === "blocked") store.setState(created.work.workId, "blocked", "test");
  return created.work;
}

describe("lane kind on the record", () => {
  test("a work without a lane value is an anima work; a provided work keeps its kind and names it in its events", () => {
    const anima = store.createWork({ repo: "rfcclub/anima", issue: 1, approvedDigest: DIGEST, config: loadWorkConfig({}) }).work;
    expect(anima.lane).toBe("anima");
    const provided = store.createWork({
      repo: "rfcclub/anima", issue: 2, approvedDigest: DIGEST, config: loadWorkConfig({}), lane: "provided",
    }).work;
    expect(provided.lane).toBe("provided");
    expect(store.getWork(provided.workId)!.lane).toBe("provided");
    const created = store.listEvents(provided.workId).find((event) => event.kind === "created");
    expect(created?.detail).toMatchObject({ lane: "provided" });
  });

  test("a claimer's lane kind must match the work's", () => {
    expect(laneMismatch("anima", "provided")).not.toBeNull();
    expect(laneMismatch("provided", "anima")).not.toBeNull();
    expect(laneMismatch(undefined, "anima")).toBeNull();
    expect(laneMismatch("provided", "provided")).toBeNull();
  });
});

describe("a provided claimer carries the work", () => {
  test("two checkpoints and a done report: the events carry both checkpoints with their notes and the PR is verified", async () => {
    providedWork();
    const claimer = fakeClaimer([{ cause: "done", checkpoints: 2 }]);
    const { jobs, consumer, executor } = build({
      runner: async (input) => {
        expect((await input.checkpoint("done: parser. next: tests. blocked: none.")).ok).toBe(true);
        expect((await input.checkpoint("done: tests. next: publish. blocked: none.")).ok).toBe(true);
        expect(input.capability.token).toBe("capability-token");
        return claimer.runner(input);
      },
    });
    jobs.queued.push(workJob());
    await consumer.tick();

    expect(executor.runs).toBe(0);
    const checkpoints = store.listEvents("wabc1234ef0").filter((event) => event.kind === "provided-checkpoint");
    expect(checkpoints.map((event) => event.detail)).toEqual([
      { sessionId: expect.any(String), seq: 1, head: HEAD_1, note: "done: parser. next: tests. blocked: none." },
      { sessionId: expect.any(String), seq: 2, head: HEAD_2, note: "done: tests. next: publish. blocked: none." },
      // The host's own final checkpoint at the done stop.
      { sessionId: expect.any(String), seq: 3, head: HEAD_2, note: "final checkpoint" },
    ]);
    expect(jobs.reports.map((r) => r.report)).toEqual([
      { outcome: "done", evidenceRef: "https://github.com/rfcclub/anima/pull/12" },
    ]);
    expect(store.getWork("wabc1234ef0")!.state).toBe("in-review");
  });

  test("an out_of_budget stop returns the work to the queue at the last checkpoint, and the next claimer continues from it", async () => {
    providedWork();
    const first = build({
      runner: async (input) => {
        await input.checkpoint("first checkpoint");
        await input.checkpoint("second checkpoint");
        return { cause: "out_of_budget", finalNote: "tokens spent" };
      },
    });
    first.jobs.queued.push(workJob());
    await first.consumer.tick();

    // The work is back in the queue at the second checkpoint, no in-process session was charged.
    const work = store.getWork("wabc1234ef0")!;
    expect(work.state).toBe("checkpointed");
    expect(work.sessionsUsed).toBe(0);
    expect(work.execMsUsed).toBe(0);
    const handoff = store.listEvents(work.workId).find((event) => event.kind === "provided-handoff")!;
    expect(handoff.detail).toMatchObject({ cause: "out_of_budget", head: HEAD_2, note: "second checkpoint" });
    expect(first.jobs.released.length).toBe(1);
    expect(first.executor.runs).toBe(0);

    // A second claimer (the same provided lane) continues from that head and note.
    const second = build({ runner: async (input) => {
      expect(input.resume).toEqual({ head: HEAD_2, note: "second checkpoint" });
      return { cause: "done" };
    } });
    second.jobs.queued.push(workJob({ id: "job-2" }));
    await second.consumer.tick();
    expect(store.getWork(work.workId)!.state).toBe("in-review");
  });

  test("a silent session is ended by the host and hands the work back at its last checkpoint", async () => {
    providedWork();
    const { jobs, consumer } = build({
      caps: { maxSilentMs: 40 },
      runner: async (input) => {
        await input.checkpoint("only checkpoint");
        await new Promise<void>((resolve) => input.signal.addEventListener("abort", () => resolve(), { once: true }));
        return { cause: "blocked" };
      },
    });
    jobs.queued.push(workJob());
    const tick = consumer.tick();
    await new Promise<void>((resolve) => setImmediate(resolve));
    // Drive the maximum silent time: the host's own timer aborts the session.
    await new Promise((resolve) => setTimeout(resolve, 80));
    await tick;
    const handoff = store.listEvents("wabc1234ef0").find((event) => event.kind === "provided-handoff");
    expect(handoff?.detail).toMatchObject({ head: HEAD_1, note: "only checkpoint" });
    expect(store.getWork("wabc1234ef0")!.state).toBe("checkpointed");
  });

  test("a head pushed while the session is aborted mid-push is still recorded, so the next claimer resumes from it", async () => {
    providedWork();
    const jobs = new FakeJobs();
    // No timers decide the order: the publisher loses the lease while its push is in flight, waits until the host has
    // aborted the session, and only then reports the head it pushed. The grace is long so it never races the push.
    const built = build({
      jobs,
      stopGraceMs: 30_000,
      publish: async (_note, signal) => {
        jobs.heartbeatError = new LeaseLostError(409, "lease lost");
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { ok: true as const, head: HEAD_1 };
      },
      runner: async (input) => {
        await input.checkpoint("pushed during abort");
        return { cause: "blocked" };
      },
    });
    jobs.queued.push(workJob());
    await built.consumer.tick();
    expect(store.listCheckpoints("wabc1234ef0").map((c) => c.head)).toEqual([HEAD_1]);
  });

  test("a checkpoint the host cannot verify is not acknowledged, and the earlier accepted checkpoint stands", async () => {
    providedWork();
    let second!: ProvidedCheckpointResult;
    const { jobs, consumer } = build({
      publish: async (note) => note === "first checkpoint"
        ? { ok: true as const, head: HEAD_1 }
        : { ok: false as const, reason: "push not proven on the remote" },
      runner: async (input) => {
        expect((await input.checkpoint("first checkpoint")).ok).toBe(true);
        second = await input.checkpoint("second checkpoint");
        return { cause: "out_of_budget" };
      },
    });
    jobs.queued.push(workJob());
    await consumer.tick();

    expect(second).toEqual({ ok: false, reason: "push not proven on the remote" });
    // Only the verified checkpoint is recorded: the acknowledged head is one the host pushed and proved.
    expect(store.listCheckpoints("wabc1234ef0").map((c) => c.head)).toEqual([HEAD_1]);
    const handoff = store.listEvents("wabc1234ef0").find((event) => event.kind === "provided-handoff")!;
    expect(handoff.detail).toMatchObject({ head: HEAD_1, note: "first checkpoint" });
  });

  test("an empty or oversized note is refused before the publisher moves the branch", async () => {
    providedWork();
    let published = 0;
    const results: ProvidedCheckpointResult[] = [];
    const { jobs, consumer } = build({
      publish: async () => { published++; return { ok: true as const, head: HEAD_1 }; },
      runner: async (input) => {
        results.push(await input.checkpoint("   "));
        results.push(await input.checkpoint("x".repeat(100_000)));
        return { cause: "out_of_budget" };
      },
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(results.map((r) => r.ok)).toEqual([false, false]);
    expect(published).toBe(0);
  });

  test("an explicit null provided cap is rejected, not defaulted", () => {
    expect(() => parseProvidedCaps({ maxSilentMs: null as unknown as number })).toThrow(RangeError);
    for (const bad of [123, true, "x", [] as unknown, null]) expect(() => parseProvidedCaps(bad as never)).toThrow(RangeError);
  });

  test("a driver that never settles after the host stops it does not hold the work", async () => {
    providedWork();
    const { jobs, consumer } = build({
      caps: { maxSilentMs: 40 },
      stopGraceMs: 20,
      runner: async (input) => {
        input.signal.addEventListener("abort", () => {}, { once: true });
        await input.checkpoint("only checkpoint");
        // A disconnected driver: it never resolves, even after the host aborted the session.
        return new Promise<ProvidedSessionEnd>(() => {});
      },
    });
    jobs.queued.push(workJob());
    const tick = consumer.tick();
    await new Promise((resolve) => setTimeout(resolve, 120));
    // The host returned at its last accepted checkpoint without any answer from the remote side.
    await tick;
    const handoff = store.listEvents("wabc1234ef0").find((event) => event.kind === "provided-handoff")!;
    expect(handoff.detail).toMatchObject({ head: HEAD_1, note: "only checkpoint" });
    expect(store.getWork("wabc1234ef0")!.state).toBe("checkpointed");
    // The session the host ended is closed so a restart charges nothing more.
    expect(store.latestEndedSession("wabc1234ef0")?.endedAt).not.toBeNull();
  });

  test("a host with no provided transport leaves a provided work untouched", async () => {
    // The production host builds no provided session yet (the lane is groundwork): the job is released, never run and
    // never failed, so the work is still queued for a host that does run provided sessions.
    // No work exists yet: the host must not create one it can never run.
    const jobs = new FakeJobs();
    const handler = createWorkHandler({
      store, executor: new UnusedExecutor(), github, heartbeatMs: 10, now: () => clock,
      providedClaimers: ["guest"],
      collectEvidence: async () => ({ ok: true, url: "https://github.com/rfcclub/anima/pull/12" }),
      config: loadWorkConfig({}),
    });
    const consumer = new MeshJobConsumer({
      workers: [{ agent: "guest", jobs }], github, heartbeatMs: 10, turnTimeoutMs: 1000,
      now: () => clock, work: handler, releaseBackoffMs: 0,
      runTurn: async () => { throw new Error("review path not used"); },
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(jobs.released.length).toBe(1);
    expect(store.getWork("wabc1234ef0")).toBeNull();
    expect(jobs.reports).toEqual([]);
  });

  test("a done stop whose final checkpoint cannot be published blocks the work and reports nothing", async () => {
    providedWork();
    const { jobs, consumer } = build({
      runner: async () => ({ cause: "done" }),
      publish: async () => ({ ok: false, reason: "push rejected" }),
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(store.getWork("wabc1234ef0")!.state).toBe("blocked");
    expect(jobs.reports.map((r) => r.report)).not.toContainEqual(expect.objectContaining({ outcome: "done" }));
  });

  test("a superseded session never reaches the publisher", async () => {
    providedWork();
    let published = 0;
    const { jobs, consumer } = build({
      runner: async (input) => {
        (store as unknown as { db: { run: (sql: string, params: unknown[]) => void } }).db.run(
          "UPDATE works SET generation = generation + 1 WHERE work_id = ?", ["wabc1234ef0"],
        );
        await input.checkpoint("too late");
        return { cause: "out_of_budget" };
      },
      publish: async () => { published += 1; return { ok: true, head: HEAD_1 }; },
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(published).toBe(0);
  });

  test("a checkpoint after the fence moved is refused", async () => {
    providedWork();
    let refused!: boolean;
    const { jobs, consumer } = build({
      runner: async (input) => {
        // Another writer takes the work: the generation moves and the old claim may no longer checkpoint.
        (store as unknown as { db: { run: (sql: string, params: unknown[]) => void } }).db.run(
          "UPDATE works SET generation = generation + 1 WHERE work_id = ?", ["wabc1234ef0"],
        );
        refused = (await input.checkpoint("too late")).ok;
        return { cause: "out_of_budget" };
      },
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(refused).toBe(false);
    expect(store.listCheckpoints("wabc1234ef0")).toEqual([]);
  });
});

describe("a provided session the host lost", () => {
  test("a restart ends an open provided session at its last checkpoint and charges nothing in-process", () => {
    const work = providedWork();
    const reserved = store.reserveProvidedSession(work.workId, { jobId: "job-1", claimId: "c1" }, parseProvidedCaps({ maxSilentMs: 60_000 }));
    if (!reserved.ok) throw new Error("session not reserved");
    // Fenced to this session's generation, the checkpoint the host accepted before the process died.
    expect(store.recordCheckpoint({
      workId: work.workId, sessionId: reserved.session.sessionId, generation: reserved.session.generation,
      head: HEAD_1, note: "done: parser. next: tests.",
    })).not.toBeNull();

    const budgetBefore = store.agentBudget(work.author);
    const recovered = store.recoverOpenSessions();
    expect(recovered.map((session) => session.sessionId)).toEqual([reserved.session.sessionId]);
    // Recovery skips settleBudget for a provided session: the agent's budget is untouched.
    expect(store.agentBudget(work.author)).toEqual(budgetBefore);
    const after = store.getWork(work.workId)!;
    expect(after.sessionsUsed).toBe(0);
    expect(after.execMsUsed).toBe(0);
    expect(after.iterationsUsed).toBe(0);
    expect(after.state).toBe("checkpointed");
    const handoff = store.listEvents(work.workId).find((event) => event.kind === "provided-handoff")!;
    expect(handoff.detail).toMatchObject({ head: HEAD_1, note: "done: parser. next: tests." });
  });

  test("a recovered provided session reserves nothing after the crash: it is closed and still counts", () => {
    const work = providedWork();
    const caps = parseProvidedCaps({ maxSilentMs: 60_000, maxSessionsPerWork: 2 });
    const reserved = store.reserveProvidedSession(work.workId, { jobId: "job-1", claimId: "c1" }, caps);
    if (!reserved.ok) throw new Error("session not reserved");
    store.recoverOpenSessions();

    // Recovery ends the row, so the work may be claimed again, and the recovered session still counts against the cap.
    expect(store.listSessions(work.workId).every((session) => session.endedAt !== null)).toBe(true);
    expect(store.providedSessionsUsed(work.workId)).toBe(1);
    const next = store.reserveProvidedSession(work.workId, { jobId: "job-2", claimId: "c2" }, caps);
    expect(next.ok).toBe(true);
  });
});

describe("one provided session at a time", () => {
  test("a work whose provided session is still open is not reserved for a second claimer", () => {
    const work = providedWork();
    const caps = parseProvidedCaps({ maxSilentMs: 60_000, maxSessionsPerWork: 3 });
    const first = store.reserveProvidedSession(work.workId, { jobId: "job-1", claimId: "c1" }, caps);
    if (!first.ok) throw new Error("session not reserved");
    // A checkpoint returns the work to `checkpointed`, which is reservable: the open session must still fence it.
    expect(store.recordCheckpoint({
      workId: work.workId, sessionId: first.session.sessionId, generation: first.session.generation,
      head: HEAD_1, note: "still working",
    })).not.toBeNull();

    const second = store.reserveProvidedSession(work.workId, { jobId: "job-2", claimId: "c2" }, caps);
    expect(second).toEqual({ ok: false, reason: "state" });
    expect(store.listSessions(work.workId)).toHaveLength(1);
  });

  test("the fence still lets a claimer continue once the open session ended", () => {
    const work = providedWork();
    const caps = parseProvidedCaps({ maxSilentMs: 60_000, maxSessionsPerWork: 3 });
    const first = store.reserveProvidedSession(work.workId, { jobId: "job-1", claimId: "c1" }, caps);
    if (!first.ok) throw new Error("session not reserved");
    store.closeSession(first.session.sessionId, { iterations: 0, execMs: 0, stopCause: "out_of_budget" });

    const next = store.reserveProvidedSession(work.workId, { jobId: "job-2", claimId: "c2" }, caps);
    expect(next.ok).toBe(true);
  });

  test("the last checkpoint is the newest one of the work, not the newest seq of an earlier session", () => {
    // `seq` is per session, so a later session's first checkpoint has seq 1 while the earlier session already had
    // seq 2. Ordering by seq alone would hand the next claimer the earlier session's stale head and note.
    const work = providedWork();
    const caps = parseProvidedCaps({ maxSilentMs: 60_000, maxSessionsPerWork: 3 });
    const first = store.reserveProvidedSession(work.workId, { jobId: "job-1", claimId: "c1" }, caps);
    if (!first.ok) throw new Error("session not reserved");
    for (const [head, note] of [["a".repeat(40), "a"], ["b".repeat(40), "b"]] as const) {
      expect(store.recordCheckpoint({
        workId: work.workId, sessionId: first.session.sessionId, generation: first.session.generation, head, note,
      })).not.toBeNull();
    }
    store.closeSession(first.session.sessionId, { iterations: 0, execMs: 0, stopCause: "out_of_budget" });

    const second = store.reserveProvidedSession(work.workId, { jobId: "job-2", claimId: "c2" }, caps);
    if (!second.ok) throw new Error("second session not reserved");
    expect(store.recordCheckpoint({
      workId: work.workId, sessionId: second.session.sessionId, generation: second.session.generation,
      head: "c".repeat(40), note: "c",
    })).not.toBeNull();

    expect(store.lastCheckpoint(work.workId)).toMatchObject({ head: "c".repeat(40), note: "c", seq: 1 });
    expect(store.listCheckpoints(work.workId).map((checkpoint) => checkpoint.note)).toEqual(["a", "b", "c"]);
  });
});

describe("lane boundaries", () => {
  test("an anima claimer cannot claim a provided work, and a provided claimer cannot claim an anima work", async () => {
    // Provided work, anima claimer: released, never run.
    providedWork();
    const anima = build({ agent: "finn", providedClaimers: ["guest"] });
    anima.jobs.queued.push(workJob());
    await anima.consumer.tick();
    expect(anima.executor.runs).toBe(0);
    expect(anima.jobs.released.length).toBe(1);
    expect(anima.jobs.reports).toEqual([]);

    // Anima work, provided claimer: released, never run.
    const animaWork = store.createWork({
      repo: "rfcclub/anima", issue: 8, approvedDigest: DIGEST, config: loadWorkConfig({}), workId: "wbbbb1234ef",
    }).work;
    expect(animaWork.lane).toBe("anima");
    const provided = build({ agent: "guest" });
    provided.jobs.queued.push(workJob({
      id: "job-8", target: { repo: "rfcclub/anima", kind: "issue", number: 8 }, workRef: `wbbbb1234ef.${DIGEST}`,
    }));
    await provided.consumer.tick();
    expect(provided.executor.runs).toBe(0);
    expect(provided.jobs.released.length).toBe(1);
    expect(provided.jobs.reports).toEqual([]);
  });

  test("a provided session never counts against the in-process caps and is bounded by its own", async () => {
    const work = providedWork();
    const { jobs, consumer } = build({ caps: { maxSessionsPerWork: 3 }, runner: async () => ({ cause: "out_of_budget" }) });
    for (let i = 0; i < 4; i++) {
      jobs.queued.push(workJob({ id: `job-${i}` }));
      await consumer.tick();
    }
    expect(store.getWork(work.workId)!.state).toBe("blocked");
    expect(store.getWork(work.workId)!.blockedReason).toContain("provided sessions exhausted");
  });

  test("a runner that throws synchronously closes the session and the capability and blocks the work", async () => {
    const work = providedWork();
    const { jobs, consumer } = build({ runner: (() => { throw new Error("spawn failed"); }) as never });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(store.getWork(work.workId)!.state).toBe("blocked");
    expect(store.getWork(work.workId)!.blockedReason).toContain("spawn failed");
  });

  test("a runner that settles with no result closes the session and blocks the work", async () => {
    const work = providedWork();
    const { jobs, consumer } = build({ runner: (async () => undefined) as never });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(store.getWork(work.workId)!.state).toBe("blocked");
    expect(store.lastCheckpoint(work.workId)).toBeNull();
  });

  test("a provided agent is refused when it is not on the allow-list", async () => {
    providedWork();
    const { jobs, consumer } = build({ agent: "stranger", providedClaimers: ["guest"] });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(jobs.reports.map((r) => r.report.outcome)).toEqual(["failed"]);
    expect(store.getWork("wabc1234ef0")!.state).toBe("queued");
  });
});

describe("the provided lease", () => {
  test("a lost lease ends the session and records a handoff event while the generation still owns the work", async () => {
    providedWork();
    const jobs = new FakeJobs();
    jobs.heartbeatError = new LeaseLostError(409, "lease lost");
    const { consumer } = build({
      jobs,
      runner: async (input) => {
        await input.checkpoint("before the loss");
        await new Promise<void>((resolve) => input.signal.addEventListener("abort", () => resolve(), { once: true }));
        return { cause: "done" };
      },
    });
    jobs.queued.push(workJob());
    const tick = consumer.tick();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await tick;
    expect(jobs.reports).toEqual([]);
    expect(jobs.released).toEqual([]);
    const handoff = store.listEvents("wabc1234ef0").find((event) => event.kind === "provided-handoff");
    expect(handoff?.detail).toMatchObject({ leaseLost: true, note: "before the loss" });
  });

  test("a lease lost during evidence collection still records the handoff event", async () => {
    providedWork();
    const { jobs, consumer } = build({
      runner: async (input) => {
        await input.checkpoint("before collection");
        return { cause: "done" };
      },
      evidence: async () => { throw new LeaseLostError(409, "lease lost"); },
    });
    jobs.queued.push(workJob());
    await consumer.tick();
    expect(jobs.reports).toEqual([]);
    const handoff = store.listEvents("wabc1234ef0").find((event) => event.kind === "provided-handoff");
    expect(handoff?.detail).toMatchObject({ leaseLost: true, cause: "done", head: expect.any(String) });
  });

  test("a lost lease before any checkpoint records an interrupted session and leaves the work reservable", async () => {
    providedWork();
    const jobs = new FakeJobs();
    jobs.heartbeatError = new LeaseLostError(409, "lease lost");
    const { consumer } = build({
      jobs,
      runner: async (input) => {
        await new Promise<void>((resolve) => input.signal.addEventListener("abort", () => resolve(), { once: true }));
        return { cause: "done" };
      },
    });
    jobs.queued.push(workJob());
    const tick = consumer.tick();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await tick;
    expect(store.getWork("wabc1234ef0")!.state).toBe("checkpointed");
    expect(store.openProvidedSession("wabc1234ef0")).toBe(false);
    const db = (store as unknown as { db: { query: (sql: string) => { get: (...a: unknown[]) => unknown } } }).db;
    const row = db.query("SELECT stop_cause AS c FROM work_sessions WHERE work_id = ?").get("wabc1234ef0") as { c: string };
    expect(row.c).toBe("interrupted");
  });

  test("a lost lease records no handoff when the work already moved to a new generation", async () => {
    providedWork();
    const jobs = new FakeJobs();
    jobs.heartbeatError = new LeaseLostError(409, "lease lost");
    const { consumer } = build({
      jobs,
      runner: async (input) => {
        (store as unknown as { db: { run: (sql: string, params: unknown[]) => void } }).db.run(
          "UPDATE works SET generation = generation + 1 WHERE work_id = ?", ["wabc1234ef0"],
        );
        await new Promise<void>((resolve) => input.signal.addEventListener("abort", () => resolve(), { once: true }));
        return { cause: "done" };
      },
    });
    jobs.queued.push(workJob());
    const tick = consumer.tick();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await tick;
    expect(store.listEvents("wabc1234ef0").find((event) => event.kind === "provided-handoff")).toBeUndefined();
  });
});
