import { describe, expect, test } from "bun:test";
import { LeaseLostError, type MeshClaim, type MeshJob, type MeshJobReport } from "../../src/mesh-jobs/client";
import { findReview, MeshJobConsumer, type GitHubReader, type IssueState, type JobsPort, type PullRequestReview, type TurnRunner } from "../../src/mesh-jobs/consumer";

const CLAIM_AT = Date.parse("2026-10-14T01:00:00.000Z");
const HEAD = "abc1234def5678abc1234def5678abc1234def56";

function job(overrides: Partial<MeshJob> = {}): MeshJob {
  return {
    id: "job-1", enqueuer: "poller@mesh", type: "review",
    target: { repo: "rfcclub/anima", kind: "pr", number: 80, headSha: "abc1234" },
    slots: 2, expiresAt: CLAIM_AT + 3_600_000, state: "queued", createdAt: CLAIM_AT - 1000,
    ...overrides,
  };
}

const CLAIM: MeshClaim = { id: "claim-1", jobId: "job-1", worker: "jade@anima", state: "active", leaseExpiresAt: CLAIM_AT + 300_000, evidenceRef: null };

/** Records every call; behaviour is set per test. */
class FakeJobs implements JobsPort {
  calls: string[] = [];
  reports: MeshJobReport[] = [];
  pendingCount = 1;
  claimResult: MeshClaim | null = CLAIM;
  jobResult: MeshJob = job();
  heartbeatError: Error | null = null;
  async pending() { this.calls.push("pending"); return this.pendingCount; }
  async claim() { this.calls.push("claim"); return this.claimResult; }
  async getJob(id: string) { this.calls.push(`getJob:${id}`); return this.jobResult; }
  async heartbeat(id: string) {
    this.calls.push(`heartbeat:${id}`);
    if (this.heartbeatError) throw this.heartbeatError;
    return CLAIM;
  }
  async report(id: string, report: MeshJobReport) { this.calls.push(`report:${id}`); this.reports.push(report); return CLAIM; }
}

function github(reviews: PullRequestReview[] = [], headSha = HEAD): GitHubReader & { reviewReads: number } {
  return {
    reviewReads: 0,
    async pullRequest() { return { headSha, state: "open", merged: false, title: "Queue", body: "closes #76", author: "example-author" }; },
    async diff() { return "diff --git a/src/a.ts b/src/a.ts\n+x\n"; },
    async issue() { return { title: "Intent", body: "INTENT" }; },
    async reviews() { this.reviewReads += 1; return reviews; },
  };
}

function review(overrides: Partial<PullRequestReview> = {}): PullRequestReview {
  return {
    commitId: HEAD, body: "Reviewer: Jade\nAPPROVE\nNo findings", authorType: "Bot",
    submittedAt: "2026-10-14T01:02:00Z", url: "https://github.com/rfcclub/anima/pull/80#pullrequestreview-9",
    ...overrides,
  };
}

interface FakeTurn { run: TurnRunner; calls: Array<{ agent: string; message: string; provider?: string; model?: string; intent?: { repo: string; issue: number; revision?: string } }>; aborted: boolean }

function turn(behaviour: (signal: AbortSignal) => Promise<void> = async () => {}): FakeTurn {
  const fake: FakeTurn = {
    calls: [],
    aborted: false,
    run: async ({ agent, message, signal, provider, model, intent }) => {
      fake.calls.push({ agent, message, ...(provider ? { provider } : {}), ...(model ? { model } : {}), ...(intent ? { intent } : {}) });
      signal.addEventListener("abort", () => { fake.aborted = true; });
      await behaviour(signal);
    },
  };
  return fake;
}

function consumer(jobs: FakeJobs, gh: GitHubReader, t: FakeTurn, opts: { heartbeatMs?: number; turnTimeoutMs?: number; provider?: string; model?: string; intentReviewers?: Array<{ agent: string; login: string }> } = {}) {
  const lines: string[] = [];
  const c = new MeshJobConsumer({
    workers: [{ agent: "jade", jobs, ...(opts.provider ? { provider: opts.provider, model: opts.model } : {}) }],
    github: gh,
    runTurn: t.run,
    heartbeatMs: opts.heartbeatMs ?? 60_000,
    turnTimeoutMs: opts.turnTimeoutMs ?? 600_000,
    ...(opts.intentReviewers ? { intentReviewers: opts.intentReviewers } : {}),
    now: () => CLAIM_AT,
    log: (level, message, fields) => lines.push(`${level} ${message} ${JSON.stringify(fields ?? {})}`),
  });
  return { c, lines };
}

const untilAborted = (signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) resolve();
  else signal.addEventListener("abort", () => resolve());
});

describe("MeshJobConsumer: pull path", () => {
  test("nothing pending → no claim, no turn", async () => {
    const jobs = new FakeJobs(); jobs.pendingCount = 0;
    const t = turn();
    await consumer(jobs, github(), t).c.tick();
    expect(jobs.calls).toEqual(["pending"]);
    expect(t.calls.length).toBe(0);
  });

  test("pending but nothing claimable → no job read, no turn", async () => {
    const jobs = new FakeJobs(); jobs.claimResult = null;
    const t = turn();
    await consumer(jobs, github(), t).c.tick();
    expect(jobs.calls).toEqual(["pending", "claim"]);
    expect(t.calls.length).toBe(0);
  });

  test("busy worker → a second tick makes no request", async () => {
    const jobs = new FakeJobs();
    let release!: () => void;
    const t = turn(() => new Promise<void>((resolve) => { release = resolve; }));
    const { c } = consumer(jobs, github([review()]), t);
    const first = c.tick();
    while (t.calls.length === 0) await Bun.sleep(1);
    const before = jobs.calls.length;
    await c.tick();
    expect(jobs.calls.length).toBe(before);
    release();
    await first;
    expect(jobs.reports).toEqual([{ outcome: "done", evidenceRef: review().url }]);
  });
});

describe("MeshJobConsumer: job filtering", () => {
  test("not a review job → failed, no turn", async () => {
    const jobs = new FakeJobs(); jobs.jobResult = job({ type: "revise" });
    const t = turn();
    await consumer(jobs, github(), t).c.tick();
    expect(jobs.reports).toEqual([{ outcome: "failed" }]);
    expect(t.calls.length).toBe(0);
  });

  test("review without a head → failed, no turn", async () => {
    const jobs = new FakeJobs(); jobs.jobResult = job({ target: { repo: "rfcclub/anima", kind: "pr", number: 80 } });
    const t = turn();
    await consumer(jobs, github(), t).c.tick();
    expect(jobs.reports).toEqual([{ outcome: "failed" }]);
    expect(t.calls.length).toBe(0);
  });

  test("stale head → failed, no turn", async () => {
    const jobs = new FakeJobs();
    const t = turn();
    await consumer(jobs, github([], "def5678000000000000000000000000000000000"), t).c.tick();
    expect(jobs.reports).toEqual([{ outcome: "failed" }]);
    expect(t.calls.length).toBe(0);
  });
});

describe("MeshJobConsumer: evidence", () => {
  test("PR review jobs choose the headless review profile and retain the repository target", async () => {
    const jobs = new FakeJobs();
    let input: unknown;
    const c = new MeshJobConsumer({
      workers: [{ agent: "jade", jobs }],
      github: github([review()]),
      runTurn: async (value) => { input = value; },
      heartbeatMs: 60_000, turnTimeoutMs: 600_000, now: () => CLAIM_AT,
    });
    await c.tick();
    expect(input).toMatchObject({ profile: "review", repo: "rfcclub/anima", agent: "jade" });
    expect(jobs.reports).toEqual([{ outcome: "done", evidenceRef: review().url }]);
  });

  test("matching review → done with its URL; the turn got the review message", async () => {
    const jobs = new FakeJobs();
    const t = turn();
    await consumer(jobs, github([review()]), t).c.tick();
    expect(jobs.reports).toEqual([{ outcome: "done", evidenceRef: review().url }]);
    expect(t.calls[0]!.agent).toBe("jade");
    expect(t.calls[0]!.message).toContain("PR #80 on rfcclub/anima");
    expect(t.calls[0]!.message).toContain("INTENT");
  });

  test("no matching review → failed, whatever the agent said", async () => {
    const jobs = new FakeJobs();
    const reviews = [
      review({ commitId: "fff0000000000000000000000000000000000000" }),
      review({ body: "Reviewer: finn\nAPPROVE" }),
      review({ submittedAt: "2026-10-14T00:59:58Z" }),
    ];
    const t = turn(async () => { /* the agent replies "I approved it", which is not evidence */ });
    await consumer(jobs, github(reviews), t).c.tick();
    expect(jobs.reports).toEqual([{ outcome: "failed" }]);
  });

  test("real body shapes: a `Reviewer:` first line or an `Agent:` trailer line", () => {
    // Shapes: a `Reviewer:` first line, and an `Agent:` trailer line placed last.
    const finn = review({ body: "Reviewer: finn\n\nApproved. I read the PR description" });
    const jade = review({ body: "**Conclusion: Approve** head `abc1234`.\n\n### Checked\n- ok\n\nAgent: jade" });
    const quoted = review({ body: "**Approve.** Jade's earlier note said\n> Agent: jade\nwas fine." });
    expect(findReview([finn], "finn", "abc1234", CLAIM_AT)).toBe(finn);
    expect(findReview([jade], "jade", "abc1234", CLAIM_AT)).toBe(jade);
    expect(findReview([jade], "finn", "abc1234", CLAIM_AT)).toBeNull();
    expect(findReview([quoted], "jade", "abc1234", CLAIM_AT)).toBeNull();
  });

  test("a signed review submitted by a person (not an App) is not evidence", () => {
    expect(findReview([review({ authorType: "User" })], "jade", "abc1234", CLAIM_AT)).toBeNull();
  });

  test("a head shorter than 7 characters matches nothing and is not run", async () => {
    expect(findReview([review()], "jade", "abc", CLAIM_AT)).toBeNull();
    const jobs = new FakeJobs(); jobs.jobResult = job({ target: { repo: "rfcclub/anima", kind: "pr", number: 80, headSha: "abc" } });
    const t = turn();
    await consumer(jobs, github([review()]), t).c.tick();
    expect(jobs.reports).toEqual([{ outcome: "failed" }]);
    expect(t.calls.length).toBe(0);
  });

  test("a review in the same second as the claim counts", async () => {
    const jobs = new FakeJobs();
    await consumer(jobs, github([review({ submittedAt: "2026-10-14T01:00:00Z" })]), turn()).c.tick();
    expect(jobs.reports).toEqual([{ outcome: "done", evidenceRef: review().url }]);
  });

  test("turn error with a review on GitHub → done", async () => {
    const jobs = new FakeJobs();
    const t = turn(async () => { throw new Error("cli exited 1"); });
    await consumer(jobs, github([review()]), t).c.tick();
    expect(jobs.reports).toEqual([{ outcome: "done", evidenceRef: review().url }]);
  });
});

describe("MeshJobConsumer: lease", () => {
  test("heartbeats while the turn runs", async () => {
    const jobs = new FakeJobs();
    const t = turn(() => Bun.sleep(45));
    await consumer(jobs, github([review()]), t, { heartbeatMs: 10 }).c.tick();
    const heartbeats = jobs.calls.filter((call) => call === "heartbeat:claim-1").length;
    expect(heartbeats).toBeGreaterThanOrEqual(2);
    expect(jobs.calls.lastIndexOf("heartbeat:claim-1")).toBeLessThan(jobs.calls.indexOf("report:claim-1"));
  });

  test("lease lost during the turn → abort, no report, free for the next tick", async () => {
    const jobs = new FakeJobs();
    jobs.heartbeatError = new LeaseLostError(409, "lease-lost");
    const gh = github([review()]);
    const t = turn(untilAborted);
    const { c, lines } = consumer(jobs, gh, t, { heartbeatMs: 5 });
    await c.tick();
    expect(t.aborted).toBe(true);
    expect(jobs.calls.some((call) => call.startsWith("report:"))).toBe(false);
    expect(lines.some((line) => line.includes("lease lost"))).toBe(true);
    jobs.heartbeatError = null; jobs.pendingCount = 0;
    await c.tick();
    expect(jobs.calls.at(-1)).toBe("pending");
  });

  test("turn timeout → abort, then failed without a matching review", async () => {
    const jobs = new FakeJobs();
    const t = turn(untilAborted);
    await consumer(jobs, github([]), t, { turnTimeoutMs: 15 }).c.tick();
    expect(t.aborted).toBe(true);
    expect(jobs.reports).toEqual([{ outcome: "failed" }]);
  });
});

describe("MeshJobConsumer: review model", () => {
  test("WM-4 runs the review turn with the worker's provider and model", async () => {
    const jobs = new FakeJobs();
    const t = turn();
    await consumer(jobs, github(), t, { provider: "hypercharm", model: "prism" }).c.tick();
    expect(t.calls.map(({ agent, provider, model }) => ({ agent, provider, model }))).toEqual([{ agent: "jade", provider: "hypercharm", model: "prism" }]);
  });
});

describe("MeshJobConsumer: intent review", () => {
  const BUTTON = "<!-- orca-approve -->\n- [ ] Approve\n\nA reviewer ticks the box above to approve this issue as the intent of record.";
  const BUTTON_URL = "https://github.com/rfcclub/anima/issues/7#issuecomment-1";

  function intentState(ticked: boolean, labels = ["orca:intent"], authorLogin = "rfcclub"): IssueState {
    return {
      title: "Intent", body: "INTENT", labels, authorLogin,
      comments: [{
        id: 1, author: "github-actions[bot]", url: BUTTON_URL,
        body: BUTTON.replace("- [ ] Approve", ticked ? "- [x] Approve" : "- [ ] Approve"),
        updatedAt: ticked ? "2026-10-14T01:03:00Z" : "2026-10-14T00:59:00Z",
      }],
    };
  }

  function intentJob(): MeshJob {
    return job({ type: "review-intent", target: { repo: "rfcclub/anima", kind: "issue", number: 7 } });
  }

  function intentGitHub(states: IssueState[]): GitHubReader {
    let index = 0;
    return {
      async pullRequest() { throw new Error("not used"); },
      async diff() { return ""; },
      async issue() { return { title: "Intent", body: "INTENT" }; },
      async reviews() { return []; },
      async issueState() { return states[Math.min(index++, states.length - 1)]!; },
    };
  }

  test("a ticked approval box at or after the claim is evidence; the agent is told to approve", async () => {
    const jobs = new FakeJobs(); jobs.jobResult = intentJob();
    const t = turn();
    await consumer(jobs, intentGitHub([intentState(false), intentState(true, ["orca:intent", "orca:approved"])]), t, {
      intentReviewers: [{ agent: "jade", login: "jade-gotako[bot]" }],
    }).c.tick();
    expect(t.calls[0]!.message).toContain("action=approve_intent");
    expect(jobs.reports).toEqual([{ outcome: "done", evidenceRef: BUTTON_URL }]);
  });

  test("the workflow label is required, not just a ticked box", async () => {
    const jobs = new FakeJobs(); jobs.jobResult = intentJob();
    await consumer(jobs, intentGitHub([intentState(false), intentState(true)]), turn(), {
      intentReviewers: [{ agent: "jade", login: "jade-gotako[bot]" }],
    }).c.tick();
    expect(jobs.reports).toEqual([{ outcome: "failed" }]);
  });

  test("a lookalike button from a non-workflow author is not evidence", async () => {
    const jobs = new FakeJobs(); jobs.jobResult = intentJob();
    const planted = intentState(true, ["orca:intent", "orca:approved"]);
    planted.comments[0]!.author = "fake-github-actions";
    await consumer(jobs, intentGitHub([intentState(false), planted]), turn(), {
      intentReviewers: [{ agent: "jade", login: "jade-gotako[bot]" }],
    }).c.tick();
    expect(jobs.reports).toEqual([{ outcome: "failed" }]);
  });

  test("an intent with no author login fails closed before any turn", async () => {
    const jobs = new FakeJobs(); jobs.jobResult = intentJob();
    const t = turn();
    await consumer(jobs, intentGitHub([intentState(false, ["orca:intent"], "")]), t, {
      intentReviewers: [{ agent: "jade", login: "jade-gotako[bot]" }],
    }).c.tick();
    expect(t.calls).toHaveLength(0);
    expect(jobs.reports).toEqual([{ outcome: "failed" }]);
  });

  test("a reviewer who authored the intent cannot review it", async () => {
    const jobs = new FakeJobs(); jobs.jobResult = intentJob();
    const t = turn();
    await consumer(jobs, intentGitHub([intentState(false, ["orca:intent"], "jade-gotako[bot]")]), t, {
      intentReviewers: [{ agent: "jade", login: "jade-gotako[bot]" }],
    }).c.tick();
    expect(t.calls).toHaveLength(0);
    expect(jobs.reports).toEqual([{ outcome: "failed" }]);
  });

  test("an unticked box is a failed review, even after the turn", async () => {
    const jobs = new FakeJobs(); jobs.jobResult = intentJob();
    await consumer(jobs, intentGitHub([intentState(false), intentState(false)]), turn(), {
      intentReviewers: [{ agent: "jade", login: "jade-gotako[bot]" }],
    }).c.tick();
    expect(jobs.reports).toEqual([{ outcome: "failed" }]);
  });

  test("without a configured intent reviewer the job fails without a turn", async () => {
    const jobs = new FakeJobs(); jobs.jobResult = intentJob();
    const t = turn();
    await consumer(jobs, intentGitHub([intentState(false)]), t).c.tick();
    expect(t.calls).toHaveLength(0);
    expect(jobs.reports).toEqual([{ outcome: "failed" }]);
  });

  test("an intent that is already approved reports done without a turn", async () => {
    const jobs = new FakeJobs(); jobs.jobResult = intentJob();
    const t = turn();
    await consumer(jobs, intentGitHub([intentState(false, ["orca:intent", "orca:approved"])]), t, {
      intentReviewers: [{ agent: "jade", login: "jade-gotako[bot]" }],
    }).c.tick();
    expect(t.calls).toHaveLength(0);
    expect(jobs.reports).toEqual([{ outcome: "done", evidenceRef: "https://github.com/rfcclub/anima/issues/7" }]);
  });
});

describe("MeshJobConsumer: intent review budget", () => {
  const REVIEWERS = [{ agent: "jade", login: "jade-gotako[bot]" }];
  const state: IssueState = { title: "Intent", body: "INTENT", labels: ["orca:intent"], authorLogin: "rfcclub", comments: [] };
  const intentJob = () => job({ type: "review-intent", target: { repo: "rfcclub/anima", kind: "issue", number: 7 } });
  const gh = (): GitHubReader => ({
    async pullRequest() { throw new Error("not used"); },
    async diff() { return ""; },
    async issue() { return { title: "Intent", body: "INTENT" }; },
    async reviews() { return []; },
    async issueState() { return state; },
  });

  test("an intent-review turn is told which issue it reviews, so its process can enforce one verdict", async () => {
    const jobs = new FakeJobs(); jobs.jobResult = intentJob();
    const t = turn();
    await consumer(jobs, gh(), t, { intentReviewers: REVIEWERS }).c.tick();
    expect(t.calls[0]!.intent).toEqual({ repo: "rfcclub/anima", issue: 7, revision: expect.stringMatching(/^[0-9a-f]{12}$/) });
  });

  test("each claim's turn carries the target again (SC-019)", async () => {
    const jobs = new FakeJobs(); jobs.jobResult = intentJob();
    const t = turn();
    const { c } = consumer(jobs, gh(), t, { intentReviewers: REVIEWERS });
    await c.tick();
    await c.tick();
    expect(t.calls.map((call) => call.intent)).toEqual([{ repo: "rfcclub/anima", issue: 7, revision: expect.stringMatching(/^[0-9a-f]{12}$/) }, { repo: "rfcclub/anima", issue: 7, revision: expect.stringMatching(/^[0-9a-f]{12}$/) }]);
  });

  test("a pull-request review turn carries no intent target", async () => {
    const jobs = new FakeJobs();
    const t = turn();
    await consumer(jobs, github([review()]), t).c.tick();
    expect(t.calls[0]!.intent).toBeUndefined();
  });
});

describe("MeshJobConsumer: a job pinned to another author", () => {
  /** Offers a start-work job pinned to another author, then a review job meant for this worker. */
  class QueueJobs implements JobsPort {
    readonly calls: string[] = [];
    readonly released: string[] = [];
    readonly reports: Array<{ claimId: string; report: MeshJobReport }> = [];
    private readonly queued: Array<{ job: MeshJob; claim: MeshClaim }>;
    constructor() {
      this.queued = [
        { job: job({ id: "pinned-job", type: "start-work", workRef: "w0000000009.abc1234" }), claim: { ...CLAIM, id: "claim-1", jobId: "pinned-job" } },
        { job: job({ id: "next-job" }), claim: { ...CLAIM, id: "claim-2", jobId: "next-job" } },
      ];
    }
    async pending() { this.calls.push("pending"); return this.queued.length; }
    async claim() { this.calls.push("claim"); return this.queued.shift()?.claim ?? null; }
    async getJob(id: string) { this.calls.push(`getJob:${id}`); return job({ id, ...(id === "pinned-job" ? { type: "start-work" as const, workRef: "w0000000009.abc1234" } : {}) }); }
    async heartbeat(id: string) { this.calls.push(`heartbeat:${id}`); return CLAIM; }
    async report(claimId: string, report: MeshJobReport) { this.calls.push(`report:${claimId}`); this.reports.push({ claimId, report }); return CLAIM; }
    async release(claimId: string) { this.calls.push(`release:${claimId}`); this.released.push(claimId); return CLAIM; }
  }

  const pinnedWork = { async run(): Promise<{ kind: "not-eligible" }> { return { kind: "not-eligible" }; } };

  test("the claim is handed back through the worker's port, never reported failed, and the tick claims the next job", async () => {
    const jobs = new QueueJobs();
    const t = turn();
    const c = new MeshJobConsumer({
      workers: [{ agent: "jade", jobs }], github: github([review()]), runTurn: t.run,
      heartbeatMs: 60_000, turnTimeoutMs: 600_000, work: pinnedWork, now: () => CLAIM_AT,
    });
    await c.tick();
    // The wrong-author claim is released through this worker's port: the pinned author can still run it.
    expect(jobs.released).toEqual(["claim-1"]);
    expect(jobs.reports).toEqual([{ claimId: "claim-2", report: { outcome: "done", evidenceRef: review().url } }]);
    // The free worker loses nothing but the claim: the same tick reaches the job meant for it.
    expect(jobs.calls).toContain("release:claim-1");
    expect(jobs.calls.some((call) => call === "report:claim-1")).toBe(false);
  });

  /** The same queue on a port with no `release`: the claim cannot be handed back safely. */
  class NoReleaseJobs implements JobsPort {
    readonly released: string[] = [];
    readonly reports: Array<{ claimId: string; report: MeshJobReport }> = [];
    readonly lines: string[] = [];
    private readonly queued: Array<{ job: MeshJob; claim: MeshClaim }>;
    constructor() {
      this.queued = [
        { job: job({ id: "pinned-job", type: "start-work", workRef: "w0000000009.abc1234" }), claim: { ...CLAIM, id: "claim-1", jobId: "pinned-job" } },
        { job: job({ id: "next-job" }), claim: { ...CLAIM, id: "claim-2", jobId: "next-job" } },
      ];
    }
    async pending() { return this.queued.length; }
    async claim() { return this.queued.shift()?.claim ?? null; }
    async getJob(id: string) { return job({ id, ...(id === "pinned-job" ? { type: "start-work" as const, workRef: "w0000000009.abc1234" } : {}) }); }
    async heartbeat() { return CLAIM; }
    async report(claimId: string, report: MeshJobReport) { this.reports.push({ claimId, report }); return CLAIM; }
  }

  // lumina's review: a port without `release` must not turn a not-eligible claim into a failed claim — a failed claim
  // on the job could cost the pinned author the work, the exact harm this change avoids. The claim is left to expire.
  test("a port with no release never records a not-eligible claim as failed", async () => {
    const jobs = new NoReleaseJobs();
    const t = turn();
    const lines: string[] = [];
    const c = new MeshJobConsumer({
      workers: [{ agent: "jade", jobs }], github: github([review()]), runTurn: t.run,
      heartbeatMs: 60_000, turnTimeoutMs: 600_000, work: pinnedWork, now: () => CLAIM_AT,
      log: (level, message) => lines.push(`${level} ${message}`),
    });
    await c.tick();
    // No failed claim against the job pinned to another author.
    expect(jobs.reports).toEqual([{ claimId: "claim-2", report: { outcome: "done", evidenceRef: review().url } }]);
    // The tick says why it could not hand the claim back, so the missing capability is visible.
    expect(lines.some((line) => line.startsWith("error mesh job claim cannot be released"))).toBe(true);
  });

  /** The same queue on a port whose `release` itself refuses (the lease already gone, the port erroring). */
  class ThrowingReleaseJobs extends QueueJobs {
    override async release(claimId: string): Promise<MeshClaim> {
      this.calls.push(`release:${claimId}`);
      throw new Error("release endpoint down");
    }
  }

  // lumina's review: the not-eligible claim goes through `release` when the port has it, and a `release` that throws
  // must not turn it into a failed claim on the job pinned to another author: the release error is logged instead.
  test("a not-eligible claim whose release throws is logged, never reported failed", async () => {
    const jobs = new ThrowingReleaseJobs();
    const t = turn();
    const lines: string[] = [];
    const c = new MeshJobConsumer({
      workers: [{ agent: "jade", jobs }], github: github([review()]), runTurn: t.run,
      heartbeatMs: 60_000, turnTimeoutMs: 600_000, work: pinnedWork, now: () => CLAIM_AT,
      log: (level, message) => lines.push(`${level} ${message}`),
    });
    await c.tick();
    // The release was attempted, its failure is visible, and no failed claim landed on the pinned job.
    expect(jobs.calls).toContain("release:claim-1");
    expect(lines.some((line) => line.startsWith("error mesh job release failed"))).toBe(true);
    expect(jobs.reports).toEqual([{ claimId: "claim-2", report: { outcome: "done", evidenceRef: review().url } }]);
    // The release failure does not stop the tick from reaching the job meant for this worker.
    expect(jobs.calls).toContain("getJob:next-job");
  });

  /** A port with no `release` that keeps offering the job it already skipped, as a gateway without a skipped set can. */
  class NoReleaseReofferJobs implements JobsPort {
    readonly offered: string[] = [];
    readonly reports: Array<{ claimId: string; report: MeshJobReport }> = [];
    private n = 0;
    async pending() { return 3; }
    async claim() {
      // Always the job pinned to another author: the worker can never run it and can never let go of it cleanly.
      const claim = { ...CLAIM, id: `claim-${++this.n}`, jobId: "pinned-job" };
      this.offered.push(claim.id);
      return claim;
    }
    async getJob(id: string) { return job({ id, type: "start-work", workRef: "w0000000009.abc1234" }); }
    async heartbeat() { return CLAIM; }
    async report(claimId: string, report: MeshJobReport) { this.reports.push({ claimId, report }); return CLAIM; }
  }

  // lumina's review: the claim held on a no-release port is offered again when the worker loops. It must not become a
  // failed claim on the pinned job, and the tick must still end: the queue's own count bounds the scan.
  test("a no-release port re-offering the held claim neither fails it nor loops forever", async () => {
    const jobs = new NoReleaseReofferJobs();
    const t = turn();
    const lines: string[] = [];
    const c = new MeshJobConsumer({
      workers: [{ agent: "jade", jobs }], github: github([review()]), runTurn: t.run,
      heartbeatMs: 60_000, turnTimeoutMs: 600_000, work: pinnedWork, now: () => CLAIM_AT,
      log: (level, message) => lines.push(`${level} ${message}`),
    });
    await c.tick();
    // The scan ends once the queue's count is spent instead of claiming the un-runnable job forever.
    expect(jobs.offered).toHaveLength(4);
    // Not one of those claims is reported failed: the pinned author can still run that job.
    expect(jobs.reports).toEqual([]);
    expect(lines.filter((line) => line.startsWith("info mesh job re-offered after a skip"))).toHaveLength(3);
    expect(lines.filter((line) => line.startsWith("error mesh job claim cannot be released"))).toHaveLength(4);
    // No turn ran: the worker never got a job it may run.
    expect(t.calls).toHaveLength(0);
  });

  // lumina's review: `mustRelease` is opt-in. A work handler that hands its own claim back ("release") keeps the old
  // behaviour on a port without `release`: the claim is reported failed, not left to expire.
  test("a work handler's own release on a no-release port still reports the claim failed", async () => {
    const jobs = new NoReleaseJobs();
    const t = turn();
    const lines: string[] = [];
    const handler = { async run(): Promise<{ kind: "release" }> { return { kind: "release" }; } };
    const c = new MeshJobConsumer({
      workers: [{ agent: "jade", jobs }], github: github([review()]), runTurn: t.run,
      heartbeatMs: 60_000, turnTimeoutMs: 600_000, work: handler, now: () => CLAIM_AT,
      log: (level, message) => lines.push(`${level} ${message}`),
    });
    await c.tick();
    // The old behaviour, unchanged: the claim is reported failed and the tick stops there.
    expect(jobs.reports).toEqual([{ claimId: "claim-1", report: { outcome: "failed" } }]);
    expect(lines.some((line) => line.startsWith("error mesh job claim cannot be released"))).toBe(false);
  });

  test("the skipped claim is released before the next job runs, not after it", async () => {
    const jobs = new QueueJobs();
    let releasedWhileRunning: string[] | null = null;
    const t = turn();
    const work = { async run(): Promise<{ kind: "not-eligible" }> { return { kind: "not-eligible" }; } };
    const c = new MeshJobConsumer({
      workers: [{ agent: "jade", jobs }], github: github([review()]),
      runTurn: async (input) => {
        // The long-running next job: record what the skipped author could already claim at this moment.
        releasedWhileRunning = [...jobs.released];
        return t.run(input);
      },
      heartbeatMs: 60_000, turnTimeoutMs: 600_000, work, now: () => CLAIM_AT,
    });
    await c.tick();
    expect(releasedWhileRunning).toEqual(["claim-1"]);
    expect(jobs.released).toEqual(["claim-1"]);
  });
});

describe("MeshJobConsumer: a queue of jobs pinned to other authors", () => {
  /** A queue whose head is full of jobs this worker may not run, then one review job meant for it. */
  class PinnedAheadJobs implements JobsPort {
    readonly released: string[] = [];
    readonly reports: Array<{ claimId: string; report: MeshJobReport }> = [];
    private readonly queued: Array<{ job: MeshJob; claim: MeshClaim }>;
    constructor(pinned: number) {
      this.queued = [
        ...Array.from({ length: pinned }, (_, i) => ({
          job: job({ id: `pinned-${i}`, type: "start-work" as const, workRef: `w000000${i}.abc1234` }),
          claim: { ...CLAIM, id: `claim-p${i}`, jobId: `pinned-${i}` },
        })),
        { job: job({ id: "next-job" }), claim: { ...CLAIM, id: "claim-next", jobId: "next-job" } },
      ];
    }
    async pending() { return this.queued.length; }
    async claim() { return this.queued.shift()?.claim ?? null; }
    async getJob(id: string) {
      return job({ id, ...(id.startsWith("pinned-") ? { type: "start-work" as const, workRef: "w0000000009.abc1234" } : {}) });
    }
    async heartbeat() { return CLAIM; }
    async report(claimId: string, report: MeshJobReport) { this.reports.push({ claimId, report }); return CLAIM; }
    async release(claimId: string) { this.released.push(claimId); return CLAIM; }
  }

  const pinnedWork = { async run(): Promise<{ kind: "not-eligible" }> { return { kind: "not-eligible" }; } };

  // anima#716 (miriam's review): a fixed claim budget starves a worker when more ineligible jobs than that are queued
  // ahead of the one meant for it. The budget must follow the queue, so the worker reaches its job in one tick.
  test("a worker skips more ineligible jobs than any fixed budget and still runs the job meant for it", async () => {
    const jobs = new PinnedAheadJobs(8);
    const t = turn();
    const c = new MeshJobConsumer({
      workers: [{ agent: "jade", jobs }], github: github([review()]), runTurn: t.run,
      heartbeatMs: 60_000, turnTimeoutMs: 600_000, work: pinnedWork, now: () => CLAIM_AT,
    });
    await c.tick();
    expect(jobs.reports).toEqual([{ claimId: "claim-next", report: { outcome: "done", evidenceRef: review().url } }]);
    // Every skipped claim is handed back, none reported failed, so the pinned authors can still run their jobs.
    expect(jobs.released).toHaveLength(8);
  });

  /** A gateway that offers an already-released job again before the jobs queued behind it (it has no skipped set). */
  class ReofferJobs implements JobsPort {
    readonly claims: string[] = [];
    readonly released: string[] = [];
    readonly reports: Array<{ claimId: string; report: MeshJobReport }> = [];
    private readonly script = ["pinned-a", "pinned-a", "pinned-b", "next-job"];
    private n = 0;
    async pending() { return this.script.length; }
    async claim() {
      const jobId = this.script.shift();
      if (!jobId) return null;
      const claim = { ...CLAIM, id: `claim-${++this.n}`, jobId };
      this.claims.push(claim.id);
      return claim;
    }
    async getJob(id: string) {
      return job({ id, ...(id.startsWith("pinned-") ? { type: "start-work" as const, workRef: "w0000000009.abc1234" } : {}) });
    }
    async heartbeat() { return CLAIM; }
    async report(claimId: string, report: MeshJobReport) { this.reports.push({ claimId, report }); return CLAIM; }
    async release(claimId: string) { this.released.push(claimId); return CLAIM; }
  }

  // lumina's review: a gateway that re-offers a released, skipped job must not end the tick before the job meant for
  // this worker. The re-offer is held like the first claim and the scan goes on, so the free author reaches its job.
  test("a re-offered skipped job does not end the tick before the job meant for this worker", async () => {
    const jobs = new ReofferJobs();
    const t = turn();
    const c = new MeshJobConsumer({
      workers: [{ agent: "jade", jobs }], github: github([review()]), runTurn: t.run,
      heartbeatMs: 60_000, turnTimeoutMs: 600_000, work: pinnedWork, now: () => CLAIM_AT,
    });
    await c.tick();
    expect(jobs.claims).toEqual(["claim-1", "claim-2", "claim-3", "claim-4"]);
    expect(jobs.reports).toEqual([{ claimId: "claim-4", report: { outcome: "done", evidenceRef: review().url } }]);
    // Both skipped jobs and the re-offer are handed back, none reported failed: their authors can still run them.
    expect(jobs.released).toEqual(["claim-1", "claim-2", "claim-3"]);
  });
});
