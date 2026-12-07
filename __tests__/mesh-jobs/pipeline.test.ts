import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildIntentReviewJob,
  buildStartWorkJob,
  dispatchApprovedIssues,
  dispatchIntentReviews,
  dispatchPrReviews,
  freshJob,
  notifyRereviews,
  intentRevision,
  issueDigest,
  loadPipelineConfig,
  type PipelineConfig,
} from "../../src/mesh-jobs/pipeline";
import { issueDigest12 } from "../../src/work/approval";
import { approvalMarker, objectionMarker, ownerGrantLabelMarker, revisionMarker } from "../../src/mesh-jobs/intent-quorum";
import type { MeshJobsWorkConfig } from "../../src/mesh-jobs/config";
import { HIGH_PRIORITY, HIGH_PRIORITY_LABEL, hasHighPriority } from "../../src/work/priority";
import { WorkStore, type WorkRecord } from "../../src/work/store";
import { loadWorkConfig } from "../../src/work/config";

let dir: string;
let path: string;

function write(value: unknown, mode = 0o600): void {
  writeFileSync(path, JSON.stringify(value));
  chmodSync(path, mode);
}

function errorOf(fn: () => unknown): string {
  try { fn(); } catch (error) { return error instanceof Error ? error.message : String(error); }
  throw new Error("expected a throw");
}

const WORK: MeshJobsWorkConfig = {
  author: "finn",
  authorActor: "finn-gotako[bot]",
  authorMeshId: "finn-anima-cab0dbd4@host-1",
  enqueuer: "finn",
  base: "master",
  reviewers: [{ agent: "cleo", meshId: "cleo-anima-cab0dbd4@host-1", login: "cleo-gotako[bot]" }],
  releaseBackoffMs: 30_000,
  reconcileIntervalMs: 60_000,
  perToolCallMs: 120_000,
  cloneUrl: "/Users/user/work/{repo}",
};

const CONFIG: PipelineConfig = {
  repos: ["rfcclub/anima"], reviewRepos: ["rfcclub/anima"], intervalMs: 300_000,
  issueLabel: "orca:approved", intentLabel: "orca:intent", notBefore: 0,
  maxPerPoll: 3, maxIntentPerPoll: 2, maxReviewPerPoll: 3,
};

function issue(number: number, body: string, labels = ["orca:intent", "orca:approved"], createdAt = "2026-11-01T00:00:00Z") {
  return { number, title: `issue ${number}`, body, createdAt, labels: labels.map((name) => ({ name })) };
}

/** The owner's hand approval as the installed workflow records it: a per-revision grant (#780). */
function ownerGrant(issue: { number: number; title: string; body: string }): string {
  return JSON.stringify({
    id: 900 + issue.number, user: { login: "github-actions[bot]" }, html_url: "u",
    body: `The owner applied the approval label to this revision by hand.\n\n${ownerGrantLabelMarker(intentRevision(issue.title, issue.body))}`,
  });
}

/**
 * Wraps a gh fake that answers only the issue list: a later comment read then reports the owner's own hand grant for
 * that issue's text, which is the evidence the installed workflow records and the only evidence a label alone carries
 * (#780). Nothing else about the fake changes.
 */
function ownerLabelled(gh: (args: string[]) => Promise<string>): (args: string[]) => Promise<string> {
  const listed = new Map<number, { number: number; title: string; body: string }>();
  return async (args: string[]) => {
    const out = await gh(args);
    if (args[0] === "issue") {
      for (const entry of JSON.parse(out) as Array<{ number: number; title: string; body: string }>) listed.set(entry.number, entry);
      return out;
    }
    // Only a comment read is answered here; every other call (PR lists, label reads) passes through untouched.
    if (args[0] !== "api") return out;
    const number = Number(/\/issues\/(\d+)\//.exec(args[1] ?? "")?.[1]);
    const found = listed.get(number);
    return found ? ownerGrant(found) : "";
  };
}

function workRecord(overrides: Partial<WorkRecord> = {}): WorkRecord {
  return {
    workId: "w13873f3ae3", repo: "rfcclub/anima", issue: 7, approvedDigest: "abcdef123456",
    author: "finn", provider: "agnes", model: "agnes-3.0-flash", state: "accepted",
    generation: 1, branch: "work/7-w13873f3ae3", root: "/tmp/work", caps: {} as WorkRecord["caps"],
    sessionsUsed: 0, iterationsUsed: 0, execMsUsed: 0, blockedReason: null,
    prNumber: null, prHead: null, prUrl: null, startJobId: null,
    createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z",
    ...overrides,
  };
}

function logLines(): Array<{ level: string; message: string; fields?: Record<string, unknown> }> {
  return [];
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pipeline-config-"));
  path = join(dir, "pipeline.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("loadPipelineConfig", () => {
  test("absent file → null", () => {
    expect(loadPipelineConfig(path)).toBeNull();
  });

  test("readable by others → throws without echoing content", () => {
    write({ repos: ["rfcclub/anima"], intervalMs: 300_000 }, 0o644);
    const message = errorOf(() => loadPipelineConfig(path));
    expect(message).toContain("mode 0600");
  });

  test("defaults issueLabel, intentLabel, reviewRepos and caps", () => {
    write({ repos: ["rfcclub/anima"], notBefore: "2026-11-01T20:00:00Z" });
    expect(loadPipelineConfig(path)).toEqual({
      repos: ["rfcclub/anima"], reviewRepos: ["rfcclub/anima"], intervalMs: 300_000,
      issueLabel: "orca:approved", intentLabel: "orca:intent",
      notBefore: Date.parse("2026-11-01T20:00:00Z"),
      maxPerPoll: 3, maxIntentPerPoll: 2, maxReviewPerPoll: 3, maxStartRedispatch: 2,
    });
  });

  test("maxStartRedispatch is a bounded integer", () => {
    write({ repos: ["rfcclub/anima"], notBefore: "2026-11-01T20:00:00Z", maxStartRedispatch: 0 });
    expect(loadPipelineConfig(path)!.maxStartRedispatch).toBe(0);
    write({ repos: ["rfcclub/anima"], notBefore: "2026-11-01T20:00:00Z", maxStartRedispatch: 11 });
    expect(errorOf(() => loadPipelineConfig(path))).toContain("maxStartRedispatch");
  });

  test("notBefore is required so a missing field cannot drain the backlog", () => {
    write({ repos: ["rfcclub/anima"] });
    expect(errorOf(() => loadPipelineConfig(path))).toContain("notBefore");
  });

  test("parses notBefore, reviewRepos and caps", () => {
    write({
      repos: ["rfcclub/anima"], reviewRepos: ["rfcclub/anima", "rfcclub/colony-mesh"],
      notBefore: "2026-11-01T20:00:00Z", maxPerPoll: 1, maxIntentPerPoll: 4, maxReviewPerPoll: 2,
    });
    expect(loadPipelineConfig(path)).toMatchObject({
      reviewRepos: ["rfcclub/anima", "rfcclub/colony-mesh"],
      notBefore: Date.parse("2026-11-01T20:00:00Z"), maxPerPoll: 1, maxIntentPerPoll: 4, maxReviewPerPoll: 2,
    });
  });

  test("invalid fields are refused", () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ repos: [] }, "repos"],
      [{ repos: ["not-a-repo"] }, "repo"],
      [{ repos: ["a/b", "a/b"] }, "duplicate"],
      [{ repos: ["a/b"], intervalMs: 500 }, "intervalMs"],
      [{ repos: ["a/b"], issueLabel: "bad label" }, "issueLabel"],
      [{ repos: ["a/b"], intentLabel: "bad label" }, "intentLabel"],
      [{ repos: ["a/b"], reviewRepos: ["bad"] }, "review repo"],
      [{ repos: ["a/b"], notBefore: "not a date" }, "notBefore"],
      [{ repos: ["a/b"], maxPerPoll: 0 }, "maxPerPoll"],
      [{ repos: ["a/b"], maxIntentPerPoll: 11 }, "maxIntentPerPoll"],
      [{ repos: ["a/b"], maxReviewPerPoll: 0 }, "maxReviewPerPoll"],
      [{ repos: ["a/b"], extra: true }, "unknown field"],
    ];
    for (const [value, field] of cases) {
      write({ notBefore: "2026-11-01T00:00:00Z", ...value });
      expect(errorOf(() => loadPipelineConfig(path))).toContain(field);
    }
  });
});

describe("issueDigest", () => {
  test("matches the mesh work digest for the same body", () => {
    const body = "Approved body\n";
    expect(issueDigest(body)).toBe(createHash("sha256").update(body, "utf8").digest("hex").slice(0, 12));
    expect(issueDigest(body)).toBe(issueDigest12(body));
    expect(issueDigest(null)).toBe(createHash("sha256").update("", "utf8").digest("hex").slice(0, 12));
  });
});

describe("freshJob", () => {
  test("a replay with the original createdAt does not spend the cap", () => {
    expect(freshJob({ createdAt: 1_000_000 }, 1_000_000)).toBe(true);
    expect(freshJob({ createdAt: 0 }, 1_000_000)).toBe(false);
    expect(freshJob({}, 1_000_000)).toBe(false);
  });
});

describe("buildStartWorkJob", () => {
  test("has the shape the gateway and work runtime expect", () => {
    const job = buildStartWorkJob({ repo: "rfcclub/anima", issue: 7, digest: "abcdef123456", authorMeshId: WORK.authorMeshId, now: 1_000 });
    expect(job).toMatchObject({
      type: "start-work",
      target: { repo: "rfcclub/anima", kind: "issue", number: 7 },
      slots: 1,
      eligible: [WORK.authorMeshId],
      priority: -10,
      expiresAt: 1_000 + 86_400_000,
      idempotencyKey: "work:rfcclub/anima#7:abcdef123456",
    });
    expect(String(job.workRef)).toMatch(/^w[0-9a-f]{10}\.abcdef123456$/);
  });

  test("every listed author is eligible, the primary first", () => {
    const job = buildStartWorkJob({
      repo: "rfcclub/anima", issue: 7, digest: "abcdef123456", authorMeshId: WORK.authorMeshId,
      extraAuthorMeshIds: ["jade@anima", "kai@anima"], now: 1_000,
    });
    expect(job.eligible).toEqual([WORK.authorMeshId, "jade@anima", "kai@anima"]);
  });
});

describe("dispatchApprovedIssues", () => {
  test("enqueues one job for an approved issue with no active work", async () => {
    const enqueued: Array<Record<string, unknown>> = [];
    const logs = logLines();
    const count = await dispatchApprovedIssues({
      config: CONFIG, work: WORK,
      store: { listWorks: () => [workRecord({ issue: 99 })] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1", state: "queued", createdAt: Date.now() } as never; } },
      gh: ownerLabelled(async () => JSON.stringify([issue(7, "body")])),
      log: (level, message, fields) => logs.push({ level, message, fields }),
      now: () => 1_000,
    });
    expect(count).toBe(1);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toMatchObject({ type: "start-work", target: { repo: "rfcclub/anima", kind: "issue", number: 7 } });
    expect(logs.some((line) => line.message === "issue dispatched")).toBe(true);
  });

  test("makes the extra authors eligible for the start-work job", async () => {
    const enqueued: Array<Record<string, unknown>> = [];
    await dispatchApprovedIssues({
      config: CONFIG, work: { ...WORK, extraAuthors: [{ agent: "jade", meshId: "jade@anima" }] },
      store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1", state: "queued", createdAt: Date.now() } as never; } },
      gh: ownerLabelled(async () => JSON.stringify([issue(7, "body")])),
      log: () => {},
      now: () => 1_000,
    });
    expect(enqueued[0]!.eligible).toEqual([WORK.authorMeshId, "jade@anima"]);
  });

  test("a label left behind by an edit starts nothing for the new revision (#780)", async () => {
    // The workflow applied the label for an older title+body; the issue was then edited and its new revision has no
    // quorum. The label is still on the issue, but it names no text, so no work is dispatched for what is there now.
    const newer = intentRevision("issue 7", "new body");
    const older = intentRevision("issue 7", "body");
    const comments = [
      { id: 1, author: "cleo-gotako[bot]", body: `Approved.\n\n${approvalMarker(older)}`, url: "u1" },
      { id: 2, author: "github-actions[bot]", body: `Approved by the quorum.\n\n<!-- anima-intent-approved:${older} -->`, url: "u2" },
    ].map((c) => JSON.stringify({ id: c.id, user: { login: c.author }, body: c.body, html_url: c.url })).join("\n");
    const enqueued: unknown[] = [];
    const logs = logLines();
    const count = await dispatchApprovedIssues({
      config: CONFIG, work: WORK, store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1", state: "queued", createdAt: 1_000 } as never; } },
      gh: async (args) => (args[0] === "issue" ? JSON.stringify([issue(7, "new body")]) : comments),
      log: (level, message, fields) => logs.push({ level, message, fields }),
      now: () => 1_000,
    });
    expect(count).toBe(0);
    expect(enqueued).toHaveLength(0);
    expect(logs.some((line) => line.message === "issue dispatch skipped: the label does not cover this revision")).toBe(true);
    expect(newer).not.toBe(older);
  });

  test("a quorum on the exact title and body dispatches the work", async () => {
    const revision = intentRevision("issue 7", "body");
    const comments = [
      { id: 1, author: "cleo-gotako[bot]", body: `Approved.\n\n${approvalMarker(revision)}`, url: "u1" },
    ].map((c) => JSON.stringify({ id: c.id, user: { login: c.author }, body: c.body, html_url: c.url })).join("\n");
    const enqueued: unknown[] = [];
    const count = await dispatchApprovedIssues({
      config: CONFIG, work: { ...WORK, reviewers: [
        { agent: "cleo", meshId: "cleo-anima-cab0dbd4@host-1", login: "cleo-gotako[bot]" },
        { agent: "pia", meshId: "pia-anima-cab0dbd4@host-1", login: "pia-gotako[bot]" },
      ] }, store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1", state: "queued", createdAt: 1_000 } as never; } },
      gh: async (args) => (args[0] === "issue" ? JSON.stringify([issue(7, "body")])
        : [comments, JSON.stringify({ id: 2, user: { login: "pia-gotako[bot]" }, body: `Approved.\n\n${approvalMarker(revision)}`, html_url: "u2" })].join("\n")),
      log: () => {},
      now: () => 1_000,
    });
    expect(count).toBe(1);
    expect(enqueued).toHaveLength(1);
  });

  test("an issue that lost the approval label starts nothing, even with no review trace (#780)", async () => {
    // The poll lists issues by the label, but the label can be gone by the time the dispatch decides: the owner's
    // own hand label is the one approval that needs no review trace, so a missing label must not be assumed present.
    const enqueued: unknown[] = [];
    const logs = logLines();
    const count = await dispatchApprovedIssues({
      config: CONFIG, work: WORK, store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1", state: "queued", createdAt: 1_000 } as never; } },
      gh: async (args) => (args[0] === "issue" ? JSON.stringify([issue(7, "body", ["orca:intent"])]) : ""),
      log: (level, message, fields) => logs.push({ level, message, fields }),
      now: () => 1_000,
    });
    expect(count).toBe(0);
    expect(enqueued).toHaveLength(0);
    expect(logs.some((line) => line.message === "issue dispatch skipped: the label does not cover this revision")).toBe(true);
  });

  test("a label with no review evidence starts nothing: a deleted button cannot authorise it (#780 review)", async () => {
    // The label is on the issue but every comment is gone (the workflow's button and audit note were removed, or the
    // comments were deleted). A label names no text, so with no evidence bound to this revision it authorises nothing.
    const enqueued: unknown[] = [];
    const logs = logLines();
    const count = await dispatchApprovedIssues({
      config: CONFIG, work: WORK, store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1", state: "queued", createdAt: 1_000 } as never; } },
      gh: async (args) => (args[0] === "issue" ? JSON.stringify([issue(7, "body")]) : ""),
      log: (level, message, fields) => logs.push({ level, message, fields }),
      now: () => 1_000,
    });
    expect(count).toBe(0);
    expect(enqueued).toHaveLength(0);
    expect(logs.some((line) => line.message === "issue dispatch skipped: the label does not cover this revision")).toBe(true);
  });

  test("skips an issue whose work is still active", async () => {
    const enqueued: unknown[] = [];
    const count = await dispatchApprovedIssues({
      config: CONFIG, work: WORK,
      store: { listWorks: () => [workRecord({ issue: 7, state: "in-review" })] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1", state: "queued", createdAt: Date.now() } as never; } },
      gh: ownerLabelled(async () => JSON.stringify([issue(7, "body")])),
      log: () => {},
    });
    expect(count).toBe(0);
    expect(enqueued).toHaveLength(0);
  });

  test("skips a blocked work until the approval content changes", async () => {
    const enqueued: unknown[] = [];
    const body = "blocked body";
    const count = await dispatchApprovedIssues({
      config: CONFIG, work: WORK,
      store: { listWorks: () => [workRecord({ issue: 7, state: "blocked", approvedDigest: issueDigest(body) })] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1", state: "queued", createdAt: Date.now() } as never; } },
      gh: ownerLabelled(async () => JSON.stringify([issue(7, body)])),
      log: () => {},
    });
    expect(count).toBe(0);
    expect(enqueued).toHaveLength(0);

    const changed = await dispatchApprovedIssues({
      config: CONFIG, work: WORK,
      store: { listWorks: () => [workRecord({ issue: 7, state: "blocked", approvedDigest: issueDigest(body) })] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-2", state: "queued", createdAt: Date.now() } as never; } },
      gh: ownerLabelled(async () => JSON.stringify([issue(7, "different body")])),
      log: () => {},
    });
    expect(changed).toBe(1);
  });

  test("an accepted work for the same approval is not dispatched again", async () => {
    const enqueued: unknown[] = [];
    const body = "accepted body";
    const count = await dispatchApprovedIssues({
      config: CONFIG, work: WORK,
      store: { listWorks: () => [workRecord({ issue: 7, state: "accepted", approvedDigest: issueDigest(body) })] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1", state: "queued", createdAt: Date.now() } as never; } },
      gh: ownerLabelled(async () => JSON.stringify([issue(7, body)])),
      log: () => {},
    });
    expect(count).toBe(0);
    expect(enqueued).toHaveLength(0);
  });

  describe("a start job that expired without running (#643)", () => {
    const body = "orphan body";
    const digest = issueDigest(body);
    function fakeStore(works: WorkRecord[], events: Array<{ kind: string }> = []) {
      const recorded: Array<{ workId: string; kind: string; detail: unknown }> = [];
      const states: Array<{ workId: string; state: string; reason?: string }> = [];
      return {
        recorded, states,
        store: {
          listWorks: () => works,
          listEvents: () => events as never,
          appendEvent: (workId: string, kind: string, detail: unknown) => { recorded.push({ workId, kind, detail }); },
          setState: (workId: string, state: string, reason?: string) => { states.push({ workId, state, reason }); },
        },
      };
    }
    const queuedWork = (over: Partial<WorkRecord> = {}) => workRecord({
      issue: 7, state: "queued", workId: "w1111111111", approvedDigest: digest, sessionsUsed: 0, ...over,
    });

    test("a queued work whose start job expired gets a fresh job for the same work", async () => {
      const keys: string[] = [];
      const refs: string[] = [];
      const { store, recorded } = fakeStore([queuedWork()]);
      await dispatchApprovedIssues({
        config: CONFIG, work: WORK, store,
        mesh: { getJob: async () => ({ claims: [] }) as never, enqueue: async (input: Record<string, unknown>) => {
          keys.push(String(input.idempotencyKey)); refs.push(String(input.workRef));
          return (String(input.idempotencyKey).endsWith(":r1")
            ? { id: "new-job", state: "queued", createdAt: 1_000 }
            : { id: "old-job", state: "expired", createdAt: 0 }) as never;
        } },
        gh: ownerLabelled(async () => JSON.stringify([issue(7, body)])),
        log: () => {}, now: () => 1_000,
      });
      expect(keys).toEqual([`work:rfcclub/anima#7:${digest}`, `work:rfcclub/anima#7:${digest}:r1`]);
      expect(refs[1]).toBe(`w1111111111.${digest}`);
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject({ workId: "w1111111111", kind: "start-job-redispatched" });
    });

    test("a queued work whose start job is still live is left alone", async () => {
      const keys: string[] = [];
      const { store, recorded, states } = fakeStore([queuedWork()]);
      await dispatchApprovedIssues({
        config: CONFIG, work: WORK, store,
        mesh: { getJob: async () => ({ claims: [] }) as never, enqueue: async (input: Record<string, unknown>) => { keys.push(String(input.idempotencyKey)); return { id: "live", state: "queued", createdAt: 0 } as never; } },
        gh: ownerLabelled(async () => JSON.stringify([issue(7, body)])),
        log: () => {}, now: () => 1_000,
      });
      expect(keys).toHaveLength(1);
      expect(recorded).toHaveLength(0);
      expect(states).toHaveLength(0);
    });

    test("after the configured number of re-dispatches the work is blocked with the cause", async () => {
      const keys: string[] = [];
      const { store, states } = fakeStore([queuedWork()], [{ kind: "start-job-redispatched" }, { kind: "start-job-redispatched" }]);
      await dispatchApprovedIssues({
        config: CONFIG, work: WORK, store,
        mesh: { getJob: async () => ({ claims: [] }) as never, enqueue: async (input: Record<string, unknown>) => { keys.push(String(input.idempotencyKey)); return { id: "old", state: "expired", createdAt: 0 } as never; } },
        gh: ownerLabelled(async () => JSON.stringify([issue(7, body)])),
        log: () => {}, now: () => 1_000,
      });
      expect(keys).toEqual([`work:rfcclub/anima#7:${digest}:r2`]);
      expect(states).toHaveLength(1);
      expect(states[0]).toMatchObject({ workId: "w1111111111", state: "blocked" });
      expect(states[0].reason).toContain("expired");
    });

    test("a never-started work for older issue text is superseded and the edited issue is dispatched", async () => {
      const enqueued: Array<Record<string, unknown>> = [];
      const { store, states } = fakeStore([queuedWork({ approvedDigest: "0123456789ab" })]);
      const count = await dispatchApprovedIssues({
        config: CONFIG, work: WORK, store,
        mesh: { getJob: async () => ({ claims: [] }) as never, enqueue: async (input: Record<string, unknown>) => { enqueued.push(input); return { id: "job-new", state: "queued", createdAt: 1_000 } as never; } },
        gh: ownerLabelled(async () => JSON.stringify([issue(7, body)])),
        log: () => {}, now: () => 1_000,
      });
      expect(states).toEqual([{ workId: "w1111111111", state: "blocked", reason: expect.stringContaining("superseded") }]);
      expect(count).toBe(1);
      expect(enqueued[0]).toMatchObject({ type: "start-work", idempotencyKey: `work:rfcclub/anima#7:${digest}` });
    });

    test("an approval whose first job expired before any work existed gets the next attempt, bounded", async () => {
      const keys: string[] = [];
      const { store } = fakeStore([]);
      const count = await dispatchApprovedIssues({
        config: CONFIG, work: WORK, store,
        mesh: { getJob: async () => ({ claims: [] }) as never, enqueue: async (input: Record<string, unknown>) => {
          keys.push(String(input.idempotencyKey));
          return (String(input.idempotencyKey).endsWith(":r1")
            ? { id: "new-job", state: "queued", createdAt: 1_000 }
            : { id: "old-job", state: "expired", createdAt: 0 }) as never;
        } },
        gh: ownerLabelled(async () => JSON.stringify([issue(7, body)])),
        log: () => {}, now: () => 1_000,
      });
      expect(keys).toEqual([`work:rfcclub/anima#7:${digest}`, `work:rfcclub/anima#7:${digest}:r1`]);
      expect(count).toBe(1);

      const exhausted: string[] = [];
      const none = await dispatchApprovedIssues({
        config: CONFIG, work: WORK, store,
        mesh: { getJob: async () => ({ claims: [] }) as never, enqueue: async (input: Record<string, unknown>) => { exhausted.push(String(input.idempotencyKey)); return { id: "dead", state: "expired", createdAt: 0 } as never; } },
        gh: ownerLabelled(async () => JSON.stringify([issue(7, body)])),
        log: () => {}, now: () => 1_000,
      });
      expect(exhausted).toHaveLength(3);
      expect(none).toBe(0);
    });

    test("an expired job that still has an active claim is not re-dispatched, nor blocked (#643)", async () => {
      const keys: string[] = [];
      const { store, recorded, states } = fakeStore([queuedWork()], [{ kind: "start-job-redispatched" }, { kind: "start-job-redispatched" }]);
      await dispatchApprovedIssues({
        config: CONFIG, work: WORK, store,
        mesh: {
          getJob: async () => ({ claims: [{ id: "c", state: "active" }] }) as never,
          enqueue: async (input: Record<string, unknown>) => { keys.push(String(input.idempotencyKey)); return { id: "old", state: "expired", createdAt: 0 } as never; },
        },
        gh: ownerLabelled(async () => JSON.stringify([issue(7, body)])),
        log: () => {}, now: () => 1_000,
      });
      expect(keys).toHaveLength(1);
      expect(recorded).toHaveLength(0);
      expect(states).toHaveLength(0);
    });

    test("when the claim cannot be read the expired job is left alone (fail closed)", async () => {
      const keys: string[] = [];
      const { store, recorded } = fakeStore([queuedWork()]);
      await dispatchApprovedIssues({
        config: CONFIG, work: WORK, store,
        mesh: { enqueue: async (input: Record<string, unknown>) => { keys.push(String(input.idempotencyKey)); return { id: "old", state: "expired", createdAt: 0 } as never; } },
        gh: ownerLabelled(async () => JSON.stringify([issue(7, body)])),
        log: () => {}, now: () => 1_000,
      });
      expect(keys).toHaveLength(1);
      expect(recorded).toHaveLength(0);
    });

    test("a recovery job counts toward maxPerPoll", async () => {
      const keys: string[] = [];
      const a = queuedWork({ issue: 7, workId: "w1111111111" });
      const b = queuedWork({ issue: 8, workId: "w2222222222" });
      const { store } = fakeStore([a, b]);
      const count = await dispatchApprovedIssues({
        config: { ...CONFIG, maxPerPoll: 1 }, work: WORK, store,
        mesh: { getJob: async () => ({ claims: [] }) as never, enqueue: async (input: Record<string, unknown>) => {
          keys.push(String(input.idempotencyKey));
          return (String(input.idempotencyKey).endsWith(":r1")
            ? { id: "new-job", state: "queued", createdAt: 1_000 }
            : { id: "old-job", state: "expired", createdAt: 0 }) as never;
        } },
        gh: ownerLabelled(async () => JSON.stringify([issue(7, body), issue(8, body)])),
        log: () => {}, now: () => 1_000,
      });
      expect(count).toBe(1);
      expect(keys.filter((k) => k.endsWith(":r1"))).toHaveLength(1);
    });

    test("a queued job whose only eligible worker already holds a failed claim is dead and gets the next attempt (#643)", async () => {
      const keys: string[] = [];
      const { store, recorded } = fakeStore([queuedWork()]);
      await dispatchApprovedIssues({
        config: CONFIG, work: WORK, store,
        mesh: {
          getJob: async () => ({ claims: [{ worker: WORK.authorMeshId, state: "failed" }], eligible: [WORK.authorMeshId] }) as never,
          enqueue: async (input: Record<string, unknown>) => {
            keys.push(String(input.idempotencyKey));
            return (String(input.idempotencyKey).endsWith(":r1")
              ? { id: "new-job", state: "queued", createdAt: 1_000 }
              : { id: "stuck-job", state: "queued", createdAt: 0 }) as never;
          },
        },
        gh: ownerLabelled(async () => JSON.stringify([issue(7, body)])),
        log: () => {}, now: () => 1_000,
      });
      expect(keys).toEqual([`work:rfcclub/anima#7:${digest}`, `work:rfcclub/anima#7:${digest}:r1`]);
      expect(recorded).toHaveLength(1);
    });

    test("a queued job nobody has claimed yet is alive and left alone", async () => {
      const keys: string[] = [];
      const { store, recorded } = fakeStore([queuedWork()]);
      await dispatchApprovedIssues({
        config: CONFIG, work: WORK, store,
        mesh: {
          getJob: async () => ({ claims: [], eligible: [WORK.authorMeshId] }) as never,
          enqueue: async (input: Record<string, unknown>) => { keys.push(String(input.idempotencyKey)); return { id: "live", state: "queued", createdAt: 0 } as never; },
        },
        gh: ownerLabelled(async () => JSON.stringify([issue(7, body)])),
        log: () => {}, now: () => 1_000,
      });
      expect(keys).toHaveLength(1);
      expect(recorded).toHaveLength(0);
    });

    test("a work that changed while the job was being read is not touched (#643)", async () => {
      const works = [queuedWork()];
      const { store, recorded, states } = fakeStore(works);
      await dispatchApprovedIssues({
        config: CONFIG, work: WORK, store,
        mesh: {
          getJob: async () => { works[0] = queuedWork({ state: "running", sessionsUsed: 1 }); return { claims: [] } as never; },
          enqueue: async () => ({ id: "old", state: "expired", createdAt: 0 }) as never,
        },
        gh: ownerLabelled(async () => JSON.stringify([issue(7, body)])),
        log: () => {}, now: () => 1_000,
      });
      expect(recorded).toHaveLength(0);
      expect(states).toHaveLength(0);
    });

    test("a failing gateway does not use the re-dispatch attempts up (#643)", async () => {
      const { store, recorded } = fakeStore([queuedWork()]);
      await dispatchApprovedIssues({
        config: CONFIG, work: WORK, store,
        mesh: { getJob: async () => ({ claims: [] }) as never, enqueue: async (input: Record<string, unknown>) => {
          if (String(input.idempotencyKey).endsWith(":r1")) throw new Error("gateway unavailable");
          return { id: "old", state: "expired", createdAt: 0 } as never;
        } },
        gh: ownerLabelled(async () => JSON.stringify([issue(7, body)])),
        log: () => {}, now: () => 1_000,
      });
      expect(recorded).toHaveLength(0);
    });

    test("a getJob failure on a healthy queued job does not hide the dispatch", async () => {
      const { store } = fakeStore([]);
      const count = await dispatchApprovedIssues({
        config: CONFIG, work: WORK, store,
        mesh: { getJob: async () => { throw new Error("gateway read failed"); }, enqueue: async () => ({ id: "fresh", state: "queued", createdAt: 1_000 }) as never },
        gh: ownerLabelled(async () => JSON.stringify([issue(7, body)])),
        log: () => {}, now: () => 1_000,
      });
      expect(count).toBe(1);
    });

    test("a work that already ran is never re-dispatched by this path", async () => {
      const enqueued: unknown[] = [];
      const { store } = fakeStore([queuedWork({ state: "running", sessionsUsed: 1 })]);
      await dispatchApprovedIssues({
        config: CONFIG, work: WORK, store,
        mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "x", state: "queued", createdAt: 0 } as never; } },
        gh: ownerLabelled(async () => JSON.stringify([issue(7, body)])),
        log: () => {}, now: () => 1_000,
      });
      expect(enqueued).toHaveLength(0);
    });
  });

  describe("an author's open pull request comes first (#712)", () => {
    const revising = (over: Partial<WorkRecord> = {}) => workRecord({
      workId: "w9999999999", issue: 3, state: "revising", prNumber: 232, prHead: "a".repeat(40), ...over,
    });

    test("a reserved revision keeps its author's priority while the work is running", async () => {
      const store = WorkStore.open(":memory:", { rootBase: dir });
      try {
        const existing = store.createWork({
          repo: "rfcclub/anima", issue: 3, approvedDigest: "abcdef123456", config: loadWorkConfig({ author: "finn" }),
        }).work;
        store.recordPullRequest(existing.workId, { number: 232, head: "a".repeat(40), url: "https://github.com/rfcclub/anima/pull/232" });
        store.setState(existing.workId, "revising");
        const reserved = store.reserveSession(existing.workId, { jobId: "revision", claimId: "claim" }, undefined, 0, "revise");
        if (!reserved.ok) throw new Error(`revise reservation failed: ${reserved.reason}`);
        expect(store.getWork(existing.workId)?.state).toBe("running");

        const enqueued: unknown[] = [];
        const poll = () => dispatchApprovedIssues({
          config: CONFIG, work: WORK, store,
          mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1", state: "queued", createdAt: 1_000 } as never; } },
          gh: ownerLabelled(async () => JSON.stringify([issue(7, "body")])), log: () => {}, now: () => 1_000,
        });
        expect(await poll()).toBe(0);
        expect(enqueued).toHaveLength(0);

        store.closeSession(reserved.session.sessionId, { iterations: 1, execMs: 1, stopCause: "done" });
        expect(await poll()).toBe(1);
        expect(enqueued).toHaveLength(1);
      } finally {
        store.close();
      }
    });

    for (const [name, current] of [
      ["running work without a recorded PR", revising({ state: "running", prNumber: null })],
      ["a running PR for another author", revising({ state: "running", author: "jade" })],
    ] as const) {
      test(`${name} does not hold this author`, async () => {
        const enqueued: unknown[] = [];
        const count = await dispatchApprovedIssues({
          config: CONFIG, work: WORK, store: { listWorks: () => [current] },
          mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1", state: "queued", createdAt: 1_000 } as never; } },
          gh: ownerLabelled(async () => JSON.stringify([issue(7, "body")])), log: () => {}, now: () => 1_000,
        });
        expect(count).toBe(1);
        expect(enqueued).toHaveLength(1);
      });
    }

    test("no start-work job while the author has a revise to run", async () => {
      const enqueued: unknown[] = [];
      const logs = logLines();
      const count = await dispatchApprovedIssues({
        config: CONFIG, work: WORK,
        store: { listWorks: () => [revising()] },
        mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1", state: "queued", createdAt: Date.now() } as never; } },
        gh: ownerLabelled(async () => JSON.stringify([issue(7, "body")])),
        log: (level, message, fields) => logs.push({ level, message, fields }),
        now: () => 1_000,
      });
      expect(count).toBe(0);
      expect(enqueued).toHaveLength(0);
      expect(logs.some((line) => line.message === "issue dispatch deferred: the author has a pull request waiting for changes")).toBe(true);
    });

    test("another author's revise does not hold this author's start", async () => {
      const enqueued: unknown[] = [];
      const count = await dispatchApprovedIssues({
        config: CONFIG, work: WORK,
        store: { listWorks: () => [revising({ author: "jade" })] },
        mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1", state: "queued", createdAt: Date.now() } as never; } },
        gh: ownerLabelled(async () => JSON.stringify([issue(7, "body")])),
        log: () => {},
        now: () => 1_000,
      });
      expect(count).toBe(1);
      expect(enqueued).toHaveLength(1);
    });

    test("a revise carried by an extra author also defers the poll", async () => {
      const enqueued: unknown[] = [];
      const count = await dispatchApprovedIssues({
        config: CONFIG, work: { ...WORK, extraAuthors: [{ agent: "jade", meshId: "jade@anima" }] },
        store: { listWorks: () => [revising({ author: "jade" })] },
        mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1", state: "queued", createdAt: Date.now() } as never; } },
        gh: ownerLabelled(async () => JSON.stringify([issue(7, "body")])),
        log: () => {},
        now: () => 1_000,
      });
      expect(count).toBe(0);
      expect(enqueued).toHaveLength(0);
    });

    test("a blocked work re-armed by pre-dispatch reconciliation defers the start", async () => {
      const enqueued: unknown[] = [];
      let current = revising({ state: "blocked", blockedReason: "sessions exhausted (3 of 3 used)" });
      const count = await dispatchApprovedIssues({
        config: CONFIG, work: WORK,
        store: { listWorks: () => [current] },
        beforeIssueDispatch: async () => { current = revising(); },
        mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1", state: "queued", createdAt: Date.now() } as never; } },
        gh: ownerLabelled(async () => JSON.stringify([issue(7, "body")])),
        log: () => {},
        now: () => 1_000,
      });
      expect(count).toBe(0);
      expect(enqueued).toHaveLength(0);
    });

    test("a blocked work with no recorded head does not hold the author's start", async () => {
      const enqueued: unknown[] = [];
      const count = await dispatchApprovedIssues({
        config: CONFIG, work: WORK,
        store: { listWorks: () => [revising({ state: "blocked", prHead: null, blockedReason: "sessions exhausted (3 of 3 used)" })] },
        mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1", state: "queued", createdAt: Date.now() } as never; } },
        gh: ownerLabelled(async () => JSON.stringify([issue(7, "body")])),
        log: () => {},
        now: () => 1_000,
      });
      expect(count).toBe(1);
      expect(enqueued).toHaveLength(1);
    });

    test("a blocked work for another reason than a limit does not hold the author's start", async () => {
      const enqueued: unknown[] = [];
      const count = await dispatchApprovedIssues({
        config: CONFIG, work: WORK,
        store: { listWorks: () => [revising({ state: "blocked", blockedReason: "approval changed" })] },
        mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1", state: "queued", createdAt: Date.now() } as never; } },
        gh: ownerLabelled(async () => JSON.stringify([issue(7, "body")])),
        log: () => {},
        now: () => 1_000,
      });
      expect(count).toBe(1);
      expect(enqueued).toHaveLength(1);
    });

    test("an in-review work never blocks a start: the author is not needed until a review asks", async () => {
      const enqueued: unknown[] = [];
      const count = await dispatchApprovedIssues({
        config: CONFIG, work: WORK,
        store: { listWorks: () => [revising({ state: "in-review" })] },
        mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1", state: "queued", createdAt: Date.now() } as never; } },
        gh: ownerLabelled(async () => JSON.stringify([issue(7, "body")])),
        log: () => {},
        now: () => 1_000,
      });
      expect(count).toBe(1);
      expect(enqueued).toHaveLength(1);
    });
  });

  test("skips issues created before notBefore", async () => {
    const enqueued: Array<Record<string, any>> = [];
    const count = await dispatchApprovedIssues({
      config: { ...CONFIG, notBefore: Date.parse("2026-11-01T12:00:00Z") }, work: WORK,
      store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input as Record<string, any>); return { id: "job-1", state: "queued", createdAt: Date.now() } as never; } },
      gh: ownerLabelled(async () => JSON.stringify([
        issue(7, "old", undefined, "2026-11-01T10:00:00Z"),
        issue(8, "new", undefined, "2026-11-01T13:00:00Z"),
      ])),
      log: () => {},
    });
    expect(count).toBe(1);
    expect(enqueued.map((job) => (job.target as { number: number }).number)).toEqual([8]);
  });

  test("caps the number of start-work jobs in one poll", async () => {
    const enqueued: unknown[] = [];
    const count = await dispatchApprovedIssues({
      config: { ...CONFIG, maxPerPoll: 2 }, work: WORK,
      store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job", state: "queued", createdAt: Date.now() } as never; } },
      gh: ownerLabelled(async () => JSON.stringify([1, 2, 3, 4, 5].map((n) => issue(n, `body ${n}`)))),
      log: () => {},
    });
    expect(count).toBe(2);
    expect(enqueued).toHaveLength(2);
  });

  test("ignores an issue without the approval label", async () => {
    const enqueued: unknown[] = [];
    await dispatchApprovedIssues({
      config: CONFIG, work: WORK,
      store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1", state: "queued", createdAt: Date.now() } as never; } },
      gh: ownerLabelled(async () => JSON.stringify([issue(7, "body", ["orca:intent"])])),
      log: () => {},
    });
    expect(enqueued).toHaveLength(0);
  });

  test("a failing gh poll is logged and does not throw", async () => {
    const logs = logLines();
    const count = await dispatchApprovedIssues({
      config: CONFIG, work: WORK,
      store: { listWorks: () => [] },
      mesh: { enqueue: async () => ({ id: "job-1", state: "queued", createdAt: Date.now() } as never) },
      gh: async () => { throw new Error("gh failed"); },
      log: (level, message, fields) => logs.push({ level, message, fields }),
    });
    expect(count).toBe(0);
    expect(logs.some((line) => line.message === "issue dispatch poll failed")).toBe(true);
  });

  test("an enqueue failure is logged and does not hide other issues", async () => {
    const logs = logLines();
    let calls = 0;
    const count = await dispatchApprovedIssues({
      config: CONFIG, work: WORK,
      store: { listWorks: () => [] },
      mesh: { enqueue: async () => { calls += 1; if (calls === 1) throw new Error("gateway down"); return { id: "job-2", state: "queued", createdAt: Date.now() } as never; } },
      gh: ownerLabelled(async () => JSON.stringify([issue(7, "a"), issue(8, "b")])),
      log: (level, message, fields) => logs.push({ level, message, fields }),
    });
    expect(count).toBe(1);
    expect(logs.some((line) => line.message === "issue dispatch enqueue failed")).toBe(true);
  });
});

describe("intent review dispatch", () => {
  test("buildIntentReviewJob is one job per revision and reviewer, for that reviewer only", () => {
    const job = buildIntentReviewJob({
      repo: "rfcclub/anima", issue: 7, revision: "abcdef123456",
      reviewerMeshId: "cleo@anima",
      authorMeshId: WORK.authorMeshId, now: 1_000,
    });
    expect(job).toMatchObject({
      type: "review-intent",
      target: { repo: "rfcclub/anima", kind: "issue", number: 7 },
      slots: 1,
      eligible: ["cleo@anima"],
      excluded: [WORK.authorMeshId],
      // The reviewer is part of the key: the next reviewer is a new job, a replay is the same one (#780).
      idempotencyKey: "intent:rfcclub/anima#7@abcdef123456:cleo@anima",
    });
    // The revision is the one the review tool writes into every decision marker.
    expect(intentRevision("title", "body")).toBe(
      createHash("sha256").update("title\nbody").digest("hex").slice(0, 12),
    );
  });

  test("enqueues one review-intent job for an unapproved intent", async () => {
    const enqueued: Array<Record<string, any>> = [];
    const count = await dispatchIntentReviews({
      config: CONFIG, work: WORK, store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input as Record<string, any>); return { id: "job-i", state: "queued", createdAt: Date.now() } as never; } },
      gh: ownerLabelled(async () => JSON.stringify([issue(7, "body", ["orca:intent"])])),
      log: () => {},
    });
    expect(count).toBe(1);
    expect(enqueued[0]).toMatchObject({ type: "review-intent", target: { repo: "rfcclub/anima", kind: "issue", number: 7 } });
  });

  test("an intent authored by a configured reviewer is never offered to that reviewer", async () => {
    const OTHER = {
      ...WORK,
      reviewers: [
        { agent: "cleo", meshId: "cleo-anima-cab0dbd4@host-1", login: "cleo-gotako[bot]" },
        { agent: "pia", meshId: "pia-anima-cab0dbd4@host-1", login: "pia-gotako[bot]" },
      ],
    };
    const enqueued: Array<Record<string, any>> = [];
    const authored = { ...issue(7, "body", ["orca:intent"]), author: { login: "cleo-gotako[bot]" } };
    await dispatchIntentReviews({
      config: CONFIG, work: OTHER, store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input as Record<string, any>); return { id: "job-i", state: "queued", createdAt: Date.now() } as never; } },
      gh: ownerLabelled(async () => JSON.stringify([authored])),
      log: () => {},
    });
    // One reviewer at a time, and the author's own account is not one: pia is dispatched, cleo is not.
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.eligible).toEqual(["pia-anima-cab0dbd4@host-1"]);
    expect(enqueued[0]!.excluded).toEqual(["finn-anima-cab0dbd4@host-1", "cleo-anima-cab0dbd4@host-1"]);
  });

  test("an intent whose only reviewer authored it is not dispatched at all", async () => {
    const enqueued: unknown[] = [];
    const count = await dispatchIntentReviews({
      config: CONFIG, work: WORK, store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-i", state: "queued", createdAt: Date.now() } as never; } },
      gh: ownerLabelled(async () => JSON.stringify([{ ...issue(7, "body", ["orca:intent"]), author: { login: "cleo-gotako[bot]" } }])),
      log: () => {},
    });
    expect(count).toBe(0);
    expect(enqueued).toHaveLength(0);
  });

  // Reviewing is sequential and stops early (#780): a revision gets one reviewer at a time, and one "not ready"
  // ends it. The gh fake answers the issue list first, then the comments of that issue, as the CLI does.
  /** One reviewer's own approval record: its own comment, which GitHub attributes to that account (#780). */
  const approvalRecord = (revision: string, login: string) => JSON.stringify({
    id: 1, user: { login }, body: `Approved.\n\n${approvalMarker(revision, login)}`, html_url: "u",
  });

  function decisionGh(options: {
    author?: string; title?: string; body?: string; comments?: string[];
  }) {
    const listed = [JSON.stringify([{ ...issue(7, options.body ?? "body", ["orca:intent"]), title: options.title ?? "issue 7", ...(options.author ? { author: { login: options.author } } : {}) }])];
    const comments = (options.comments ?? []).join("\n");
    return async (args: string[]) => (args[0] === "issue" ? listed[0]! : comments);
  }

  test("one reviewer is dispatched at a time; nobody else until that reviewer answers", async () => {
    const OTHER = { ...WORK, reviewers: [
      { agent: "cleo", meshId: "cleo-anima-cab0dbd4@host-1", login: "cleo-gotako[bot]" },
      { agent: "pia", meshId: "pia-anima-cab0dbd4@host-1", login: "pia-gotako[bot]" },
    ] };
    const enqueued: Array<Record<string, any>> = [];
    await dispatchIntentReviews({
      config: CONFIG, work: OTHER, store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input as Record<string, any>); return { id: "job-i", state: "queued", createdAt: Date.now() } as never; } },
      gh: decisionGh({}),
      log: () => {},
    });
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.eligible).toEqual(["cleo-anima-cab0dbd4@host-1"]);
  });

  test("after one approval the second reviewer is the next job, keyed by that reviewer", async () => {
    const OTHER = { ...WORK, reviewers: [
      { agent: "cleo", meshId: "cleo-anima-cab0dbd4@host-1", login: "cleo-gotako[bot]" },
      { agent: "pia", meshId: "pia-anima-cab0dbd4@host-1", login: "pia-gotako[bot]" },
    ] };
    const enqueued: Array<Record<string, any>> = [];
    const revision = intentRevision("issue 7", "body");
    await dispatchIntentReviews({
      config: CONFIG, work: OTHER, store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input as Record<string, any>); return { id: "job-i", state: "queued", createdAt: Date.now() } as never; } },
      gh: decisionGh({ comments: [approvalRecord(revision, "cleo-gotako[bot]")] }),
      log: () => {},
    });
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.eligible).toEqual(["pia-anima-cab0dbd4@host-1"]);
    expect(enqueued[0]!.idempotencyKey).toBe(`intent:rfcclub/anima#7@${revision}:pia-anima-cab0dbd4@host-1`);
  });

  test("the first not-ready verdict ends the revision: no other reviewer is dispatched", async () => {
    const OTHER = { ...WORK, reviewers: [
      { agent: "cleo", meshId: "cleo-anima-cab0dbd4@host-1", login: "cleo-gotako[bot]" },
      { agent: "pia", meshId: "pia-anima-cab0dbd4@host-1", login: "pia-gotako[bot]" },
    ] };
    const enqueued: unknown[] = [];
    const logs: Array<{ message: string; fields?: Record<string, unknown> }> = [];
    const revision = intentRevision("issue 7", "body");
    const count = await dispatchIntentReviews({
      config: CONFIG, work: OTHER, store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-i", state: "queued", createdAt: Date.now() } as never; } },
      gh: decisionGh({ comments: [JSON.stringify({ id: 2, user: { login: "cleo-gotako[bot]" }, body: `Not ready: a problem statement, not a concrete change.\n\n${revisionMarker(revision)}\n${objectionMarker(revision)}` })] }),
      log: (level, message, fields) => logs.push({ message, fields }),
    });
    expect(count).toBe(0);
    expect(enqueued).toHaveLength(0);
    expect(logs.find((line) => line.message === "intent review finished for this revision")?.fields?.reason).toBe("not-ready");
  });

  test("an edit after a not-ready starts again with exactly one reviewer", async () => {
    const OTHER = { ...WORK, reviewers: [
      { agent: "cleo", meshId: "cleo-anima-cab0dbd4@host-1", login: "cleo-gotako[bot]" },
      { agent: "pia", meshId: "pia-anima-cab0dbd4@host-1", login: "pia-gotako[bot]" },
    ] };
    const enqueued: Array<Record<string, any>> = [];
    const oldRevision = intentRevision("issue 7", "body");
    await dispatchIntentReviews({
      config: CONFIG, work: OTHER, store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input as Record<string, any>); return { id: "job-i", state: "queued", createdAt: Date.now() } as never; } },
      gh: decisionGh({ body: "body edited", comments: [JSON.stringify({ id: 2, user: { login: "cleo-gotako[bot]" }, body: `Not ready: unclear scope.\n\n${revisionMarker(oldRevision)}\n${objectionMarker(oldRevision)}` })] }),
      log: () => {},
    });
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.eligible).toEqual(["cleo-anima-cab0dbd4@host-1"]);
    expect(enqueued[0]!.idempotencyKey).toBe(`intent:rfcclub/anima#7@${intentRevision("issue 7", "body edited")}:cleo-anima-cab0dbd4@host-1`);
  });

  test("a quorum of approvals ends the revision: nobody is dispatched", async () => {
    const OTHER = { ...WORK, reviewers: [
      { agent: "cleo", meshId: "cleo-anima-cab0dbd4@host-1", login: "cleo-gotako[bot]" },
      { agent: "pia", meshId: "pia-anima-cab0dbd4@host-1", login: "pia-gotako[bot]" },
    ] };
    const enqueued: unknown[] = [];
    const revision = intentRevision("issue 7", "body");
    const count = await dispatchIntentReviews({
      config: CONFIG, work: OTHER, store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-i", state: "queued", createdAt: Date.now() } as never; } },
      gh: decisionGh({ comments: [approvalRecord(revision, "cleo-gotako[bot]"), approvalRecord(revision, "pia-gotako[bot]")] }),
      log: () => {},
    });
    expect(count).toBe(0);
    expect(enqueued).toHaveLength(0);
  });

  // The comment read is a single `gh api --paginate` and nothing else (#780 review): a page number in the URL beside
  // `--paginate` both double-pages and, before this guard, referenced an undeclared variable. Asserting the exact argv
  // is what keeps a reintroduced placeholder from reaching the CLI at all.
  test("the comments read is one paginated gh api call with no page placeholder", async () => {
    const OTHER = { ...WORK, reviewers: [
      { agent: "cleo", meshId: "cleo-anima-cab0dbd4@host-1", login: "cleo-gotako[bot]" },
      { agent: "pia", meshId: "pia-anima-cab0dbd4@host-1", login: "pia-gotako[bot]" },
    ] };
    const calls: string[][] = [];
    const base = decisionGh({});
    await dispatchIntentReviews({
      config: CONFIG, work: OTHER, store: { listWorks: () => [] },
      mesh: { enqueue: async () => ({ id: "job-i", state: "queued", createdAt: Date.now() }) as never },
      gh: async (args: string[]) => { calls.push(args); return base(args); },
      log: () => {},
    });
    const reads = calls.filter((args) => args[0] === "api" && String(args[1] ?? "").includes("/issues/7/comments"));
    expect(reads).toHaveLength(1);
    expect(reads[0]).toEqual([
      "api", "repos/rfcclub/anima/issues/7/comments?per_page=100", "--paginate", "--jq", ".[]",
    ]);
  });

  test("does not re-review an already approved intent", async () => {
    const enqueued: unknown[] = [];
    const errors: string[] = [];
    const calls: string[][] = [];
    const revision = intentRevision("issue 7", "body");
    // The gh fake answers each call the way the CLI does: the issue list first, then one comment object per line. A
    // well-formed comments answer is what keeps this test about the approved label rather than about a parse error
    // that happens to skip the issue (#780).
    const listed = JSON.stringify([{ ...issue(7, "body", ["orca:intent", "orca:approved"]), title: "issue 7" }]);
    const comments = JSON.stringify({
      id: 3, user: { login: "cleo-gotako[bot]" },
      body: `Approved.\n\n${approvalMarker(revision, "cleo-gotako[bot]")}`, html_url: "u",
    });
    const count = await dispatchIntentReviews({
      config: CONFIG, work: WORK, store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-i", state: "queued", createdAt: Date.now() } as never; } },
      gh: async (args: string[]) => { calls.push(args); return args[0] === "issue" ? listed : comments; },
      log: (level, message) => { if (level === "error") errors.push(message); },
    });
    expect(count).toBe(0);
    expect(enqueued).toHaveLength(0);
    expect(errors).toEqual([]);
    // The approved intent never even reaches the review decision: the approval label removes it from the intent
    // poll, so its comments are never read for a decision. Asserting the per-issue read rather than the whole call
    // shape keeps this about the approved label, not about which unrelated reads a poll happens to make (#780).
    expect(calls.filter((args) => args[0] === "api" && String(args[1] ?? "").includes("/issues/7/comments"))).toEqual([]);
  });

  test("caps intent-review jobs per poll and honors the cutoff", async () => {
    const enqueued: unknown[] = [];
    const count = await dispatchIntentReviews({
      config: { ...CONFIG, maxIntentPerPoll: 2, notBefore: Date.parse("2026-11-01T12:00:00Z") }, work: WORK,
      store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-i", state: "queued", createdAt: Date.now() } as never; } },
      gh: ownerLabelled(async () => JSON.stringify([
        issue(1, "old", ["orca:intent"], "2026-11-01T10:00:00Z"),
        issue(2, "a", ["orca:intent"], "2026-11-01T13:00:00Z"),
        issue(3, "b", ["orca:intent"], "2026-11-01T13:00:00Z"),
        issue(4, "c", ["orca:intent"], "2026-11-01T13:00:00Z"),
      ])),
      log: () => {},
    });
    expect(count).toBe(2);
    expect(enqueued).toHaveLength(2);
  });

  // The gateway replays the same job for the same issue and revision; only a new revision creates a new one.
  function fakeQueue() {
    const jobs = new Map<string, { id: string; state: string; createdAt: number }>();
    let clock = 0;
    return {
      jobs,
      advance(ms: number) { clock += ms; return clock; },
      enqueue: async (input: { idempotencyKey: string }) => {
        const existing = jobs.get(input.idempotencyKey);
        if (existing) return existing as never;
        const job = { id: `job-${jobs.size + 1}`, state: "queued", createdAt: clock };
        jobs.set(input.idempotencyKey, job);
        return job as never;
      },
    };
  }

  test("two well-separated polls over the same revision log one approximate observation", async () => {
    const logs = logLines();
    const queue = fakeQueue();
    const deps = {
      config: CONFIG, work: WORK, store: { listWorks: () => [] },
      mesh: { enqueue: queue.enqueue },
      gh: ownerLabelled(async () => JSON.stringify([issue(7, "body", ["orca:intent"])])),
      log: (level: string, message: string, fields?: Record<string, unknown>) => logs.push({ level, message, fields }),
      now: () => queue.advance(300_000),
    };

    expect(await dispatchIntentReviews(deps)).toBe(1);
    expect(await dispatchIntentReviews(deps)).toBe(0);
    expect(queue.jobs.size).toBe(1);
    expect(logs.filter((line) => line.message === "intent review dispatch observed (approximate)")).toHaveLength(1);
  });

  test("a changed revision logs an approximate observation for each revision", async () => {
    const logs = logLines();
    const queue = fakeQueue();
    let body = "body";
    const deps = {
      config: CONFIG, work: WORK, store: { listWorks: () => [] },
      mesh: { enqueue: queue.enqueue },
      gh: ownerLabelled(async () => JSON.stringify([issue(7, body, ["orca:intent"])])),
      log: (level: string, message: string, fields?: Record<string, unknown>) => logs.push({ level, message, fields }),
      now: () => queue.advance(300_000),
    };

    await dispatchIntentReviews(deps);
    body = "body edited";
    await dispatchIntentReviews(deps);
    const dispatched = logs.filter((line) => line.message === "intent review dispatch observed (approximate)");
    expect(dispatched).toHaveLength(2);
    expect(dispatched.map((line) => line.fields?.revision)).toEqual([
      intentRevision("issue 7", "body"), intentRevision("issue 7", "body edited"),
    ]);
  });

  // This deliberately records a limitation: a restart within the five-second window cannot distinguish a replay.
  test("a rapid restart can log the same replay twice, explicitly as approximate", async () => {
    const logs = logLines();
    const queue = fakeQueue();
    // Each poll starts three seconds after the previous one; the replay keeps the job's first createdAt.
    const deps = {
      config: CONFIG, work: WORK, store: { listWorks: () => [] },
      mesh: { enqueue: queue.enqueue },
      gh: ownerLabelled(async () => JSON.stringify([issue(7, "body", ["orca:intent"])])),
      log: (level: string, message: string, fields?: Record<string, unknown>) => logs.push({ level, message, fields }),
      now: () => queue.advance(3_000),
    };

    await dispatchIntentReviews(deps);
    await dispatchIntentReviews(deps);
    expect(queue.jobs.size).toBe(1);
    const observations = logs.filter((line) => line.message === "intent review dispatch observed (approximate)");
    expect(observations).toHaveLength(2);
    expect(observations.map((line) => line.fields?.jobId)).toEqual(["job-1", "job-1"]);
    expect(observations.every((line) => line.fields?.freshness === "approximate" && line.fields?.createdAt === 6_000)).toBe(true);
  });

  test("a gateway clock five seconds fast can make replay appear fresh, without claiming exact creation", async () => {
    const logs = logLines();
    let clock = 100_000;
    const job = { id: "job-skew", state: "queued", createdAt: 105_000 };
    const deps = {
      config: CONFIG, work: WORK, store: { listWorks: () => [] },
      mesh: { enqueue: async () => job as never },
      gh: ownerLabelled(async () => JSON.stringify([issue(7, "body", ["orca:intent"])])),
      log: (level: string, message: string, fields?: Record<string, unknown>) => logs.push({ level, message, fields }),
      now: () => clock,
    };
    await dispatchIntentReviews(deps);
    clock += 3_000;
    await dispatchIntentReviews(deps);
    const observations = logs.filter((line) => line.message === "intent review dispatch observed (approximate)");
    expect(observations).toHaveLength(2);
    expect(observations.every((line) => line.fields?.jobId === "job-skew" && line.fields?.createdAt === 105_000
      && line.fields?.freshness === "approximate")).toBe(true);
  });

  test("the observation line identifies its approximate freshness and gateway timestamp", async () => {
    const logs = logLines();
    const queue = fakeQueue();
    await dispatchIntentReviews({
      config: CONFIG, work: WORK, store: { listWorks: () => [] },
      mesh: { enqueue: queue.enqueue },
      gh: ownerLabelled(async () => JSON.stringify([issue(7, "body", ["orca:intent"])])),
      log: (level: string, message: string, fields?: Record<string, unknown>) => logs.push({ level, message, fields }),
      now: () => queue.advance(300_000),
    });

    const [line] = logs.filter((entry) => entry.message === "intent review dispatch observed (approximate)");
    expect(line).toBeDefined();
    expect(line?.fields).toEqual({
      repo: "rfcclub/anima", issue: 7, jobId: "job-1",
      revision: intentRevision("issue 7", "body"), createdAt: 600_000, freshness: "approximate",
    });
  });

  test("writes one summary line per poll so the poll itself stays visible", async () => {
    const logs = logLines();
    const queue = fakeQueue();
    const deps = {
      config: CONFIG, work: WORK, store: { listWorks: () => [] },
      mesh: { enqueue: queue.enqueue },
      gh: ownerLabelled(async () => JSON.stringify([issue(7, "body", ["orca:intent"]), issue(8, "other", ["orca:intent"])])),
      log: (level: string, message: string, fields?: Record<string, unknown>) => logs.push({ level, message, fields }),
      now: () => queue.advance(300_000),
    };

    await dispatchIntentReviews(deps);
    await dispatchIntentReviews(deps);
    const summary = logs.filter((line) => line.message === "intent review poll");
    expect(summary).toHaveLength(2);
    expect(summary.map((line) => line.fields)).toEqual([
      { repos: CONFIG.repos, eligible: 2, dispatched: 2, freshness: "approximate" },
      { repos: CONFIG.repos, eligible: 2, dispatched: 0, freshness: "approximate" },
    ]);
  });

  test("summary includes only repos whose issues were listed and parsed", async () => {
    const logs = logLines();
    await dispatchIntentReviews({
      config: { ...CONFIG, repos: ["example/good", "example/fail", "example/invalid"] },
      work: WORK, store: { listWorks: () => [] },
      mesh: { enqueue: async () => ({ id: "j", state: "queued", createdAt: 100_000 } as never) },
      gh: async (args) => {
        const repo = args[args.indexOf("--repo") + 1];
        if (repo === "example/fail") throw new Error("unavailable");
        return repo === "example/invalid" ? "not json" : JSON.stringify([issue(7, "body", ["orca:intent"])]);
      },
      log: (level, message, fields) => logs.push({ level, message, fields }),
      now: () => 100_000,
    });
    const [summary] = logs.filter((line) => line.message === "intent review poll");
    expect(summary!.fields).toEqual({ repos: ["example/good"], eligible: 1, dispatched: 1, freshness: "approximate" });
    expect(logs.some((line) => line.message === "intent dispatch poll failed")).toBe(true);
    expect(logs.some((line) => line.message === "intent dispatch poll returned invalid JSON")).toBe(true);
  });

  test("a failing enqueue is logged as an error on every poll", async () => {
    const logs = logLines();
    const queue = fakeQueue();
    const deps = {
      config: CONFIG, work: WORK, store: { listWorks: () => [] },
      mesh: { enqueue: async () => { throw new Error("gateway down"); } },
      gh: ownerLabelled(async () => JSON.stringify([issue(7, "body", ["orca:intent"])])),
      log: (level: string, message: string, fields?: Record<string, unknown>) => logs.push({ level, message, fields }),
      now: () => queue.advance(300_000),
    };

    await dispatchIntentReviews(deps);
    await dispatchIntentReviews(deps);
    expect(logs.filter((line) => line.message === "intent review enqueue failed")).toHaveLength(2);
    expect(logs.some((line) => line.message === "intent review dispatch observed (approximate)")).toBe(false);
  });
});

describe("re-review notices outside the lane", () => {
  const HEAD = "c".repeat(40);
  const HEAD0 = "d".repeat(40);
  /**
   * A review exactly as the GitHub reviews API returns it (snake_case). `notifyRereviews` reads pull requests
   * through `ghWorkGitHub`, which translates `commit_id`/`user`/`html_url`/`submitted_at` into the camelCase
   * `ReviewInfo` the notice is built from; the assertions below pin that translation, so a fixture that stopped
   * matching the adapter would fail rather than silently skip the notice.
   */
  function reviewRow(over: Record<string, unknown> = {}) {
    return {
      id: 1, state: "CHANGES_REQUESTED", commit_id: HEAD0, user: { login: "cleo-gotako[bot]", type: "Bot" },
      html_url: "", submitted_at: "2026-11-01T20:00:00Z", body: "", ...over,
    };
  }
  /** One pull request as GitHub's REST pull object returns it, for the notice path's fresh state read. */
  function pullRow(over: Record<string, unknown> = {}) {
    return {
      number: 230, html_url: "https://github.com/rfcclub/anima/pull/230", state: "open", merged_at: null, draft: false,
      head: { sha: HEAD, ref: "aria/730-rereview" }, base: { ref: "master", repo: { full_name: "rfcclub/anima" } },
      body: "", user: { login: "rfcclub" }, ...over,
    };
  }
  /** One open pull request exactly as GitHub's REST pull list returns it, for the paginated list read. */
  function restListRow(number: number, over: Record<string, unknown> = {}) {
    return {
      number, draft: false, created_at: "2026-11-01T20:30:00Z", user: { login: "rfcclub" },
      head: { sha: HEAD, ref: "aria/730-rereview" }, ...over,
    };
  }
  /** The list call is `gh api --paginate --jq '.[]'`, so one page is a JSON line per pull request. */
  function listPages(...pages: unknown[][]): string {
    return pages.map((page) => page.map((row) => JSON.stringify(row)).join("\n")).join("\n");
  }
  /** True for the paginated open-pull-request list read. */
  function isListCall(args: string[]): boolean {
    return args[0] === "api" && String(args[1]).includes("pulls?state=open");
  }
  /** True for a single pull request read (the notice path's fresh state and head read). */
  function isPullRead(args: string[]): boolean {
    return args[0] === "api" && /\/pulls\/\d+$/.test(String(args[1]));
  }
  /**
   * The paginated list read answers with the given pages (one open pull request by default), the REST pull read
   * answers the notice path's fresh state and head read, and the reviews API answers every other call.
   */
  function ghOf(reviews: unknown[], pull: Record<string, unknown> = {}, pages: unknown[][] = [[restListRow(230)]]): (args: string[]) => Promise<string> {
    return async (args: string[]) => {
      if (isListCall(args)) return listPages(...pages);
      if (isPullRead(args)) return JSON.stringify(pullRow(pull));
      return JSON.stringify(reviews);
    };
  }

  test("a reviewer with a standing review on an earlier head is told once, and only them", async () => {
    const sent: Array<{ target: string; text: string }> = [];
    const delivered = new Set<string>();
    const store = {
      listWorks: () => [],
      // One notice per reviewer per head, recorded before the send and delivered only once the mesh took it.
      recordRereviewNotice: (input: { login: string }) => !delivered.has(input.login),
      rereviewNoticePending: (input: { login: string }) => !delivered.has(input.login),
      rereviewNoticeSent: (input: { login: string }) => delivered.has(input.login),
      markRereviewNoticeSent: (input: { login: string }) => { delivered.add(input.login); },
      rereviewNoticeLogins: () => [],
    };
    const count = await notifyRereviews({
      config: CONFIG, work: WORK, store: store as never,
      mesh: { enqueue: async () => ({ id: "job-x", state: "queued", createdAt: Date.now() }) as never },
      gh: ghOf([reviewRow()]),
      notify: async (input) => { sent.push(input); },
      log: () => {},
    });
    expect(count).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.target).toBe("cleo-anima-cab0dbd4@host-1");
    expect(sent[0]!.text).toContain("rfcclub/anima#230");
    expect(sent[0]!.text).toContain(HEAD);
    expect(sent[0]!.text).toContain("you asked for changes");
    // HEAD0 only exists in the fixture's snake_case `commit_id`: seeing it here proves `ghWorkGitHub` translated
    // the review into `ReviewInfo` instead of the notice path reading the raw GitHub row.
    expect(sent[0]!.text).toContain(HEAD0);
  });

  test("a pull request row without an author sends nothing", async () => {
    const sent: unknown[] = [];
    const count = await notifyRereviews({
      config: CONFIG, work: WORK,
      store: {
        listWorks: () => [], recordRereviewNotice: () => true,
        rereviewNoticePending: () => false, rereviewNoticeSent: () => false, markRereviewNoticeSent: () => {},
      } as never,
      mesh: { enqueue: async () => ({ id: "job-x", state: "queued", createdAt: Date.now() }) as never },
      gh: ghOf([reviewRow()], {}, [
        [restListRow(230, { user: undefined }), restListRow(231, { user: null })],
      ]),
      notify: async (input) => { sent.push(input); },
      log: () => {},
    });
    expect(count).toBe(0);
    expect(sent).toHaveLength(0);
  });

  test("drafts, closed pull requests and works in the lane are skipped", async () => {
    const sent: unknown[] = [];
    const count = await notifyRereviews({
      config: CONFIG, work: WORK,
      store: {
        listWorks: () => [workRecord({ issue: 231, prNumber: 231 })], recordRereviewNotice: () => true,
        rereviewNoticePending: () => false, rereviewNoticeSent: () => false, markRereviewNoticeSent: () => {},
      } as never,
      mesh: { enqueue: async () => ({ id: "job-x", state: "queued", createdAt: Date.now() }) as never },
      gh: ghOf([reviewRow()], {}, [
        [restListRow(230, { draft: true }), restListRow(231)],
      ]),
      notify: async (input) => { sent.push(input); },
      log: () => {},
    });
    expect(count).toBe(0);
    expect(sent).toHaveLength(0);
  });

  test("a pull request that closed, merged or became a draft after the list is never notified", async () => {
    // The list said open and not a draft, but the pull request can move between that read and the reviews read
    // (rfcclub/anima#730). The notice path re-reads the pull request itself and refuses every stale state.
    for (const fresh of [
      { state: "closed", merged: false, draft: false },
      { state: "closed", merged: true, draft: false },
      { state: "open", merged: false, draft: true },
    ]) {
      const sent: Array<{ target: string; text: string }> = [];
      const count = await notifyRereviews({
        config: CONFIG, work: WORK,
        store: {
          listWorks: () => [], recordRereviewNotice: () => true,
          rereviewNoticePending: () => false, rereviewNoticeSent: () => false, markRereviewNoticeSent: () => {},
        } as never,
        mesh: { enqueue: async () => ({ id: "job-x", state: "queued", createdAt: Date.now() }) as never },
        gh: ghOf([reviewRow()], {
          state: fresh.state, merged_at: fresh.merged ? "2026-11-01T21:00:00Z" : null, draft: fresh.draft,
        }),
        notify: async (input) => { sent.push(input); },
        log: () => {},
      });
      expect(count).toBe(0);
      expect(sent).toHaveLength(0);
    }
  });

  test("a head that moved after the list is named as it is now, never the obsolete head", async () => {
    // A push can land between the paginated list read and the fresh read of the pull request. The notice must name
    // the head that is current then: telling a reviewer about a head that is already gone asks for nothing
    // (rfcclub/anima#730), and the notice key carries the head, so a stale one would also break the dedupe.
    const NEWER = "e".repeat(40);
    const sent: Array<{ target: string; text: string }> = [];
    const count = await notifyRereviews({
      config: CONFIG, work: WORK,
      store: {
        listWorks: () => [], recordRereviewNotice: () => true,
        rereviewNoticePending: () => false, rereviewNoticeSent: () => false, markRereviewNoticeSent: () => {},
      } as never,
      mesh: { enqueue: async () => ({ id: "job-x", state: "queued", createdAt: Date.now() }) as never },
      // The list says HEAD, the fresh read says NEWER, and the standing review is on the older HEAD0.
      gh: ghOf([reviewRow()], { head: { sha: NEWER, ref: "aria/730-rereview" } }),
      notify: async (input) => { sent.push(input); },
      log: () => {},
    });
    expect(count).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain(NEWER);
    expect(sent[0]!.text).not.toContain(HEAD);
  });

  test("a pull request on a later page of the list is notified too", async () => {
    // `gh api --paginate` returns every open pull request, so a standing reviewer on one beyond the first page is
    // told as well; a single truncated list would leave those pull requests waiting (rfcclub/anima#730).
    const sent: Array<{ target: string; text: string }> = [];
    const count = await notifyRereviews({
      config: CONFIG, work: WORK,
      store: {
        listWorks: () => [], recordRereviewNotice: () => true,
        rereviewNoticePending: () => false, rereviewNoticeSent: () => false, markRereviewNoticeSent: () => {},
      } as never,
      mesh: { enqueue: async () => ({ id: "job-x", state: "queued", createdAt: Date.now() }) as never },
      gh: ghOf([reviewRow()], {}, [[restListRow(230)], [restListRow(240)]]),
      notify: async (input) => { sent.push(input); },
      log: () => {},
    });
    expect(count).toBe(2);
    expect(sent).toHaveLength(2);
    expect(sent[0]!.text).toContain("rfcclub/anima#230");
    expect(sent[1]!.text).toContain("rfcclub/anima#240");
  });

  test("a lane pull request is never notified outside the lane, recorded by the store or not", async () => {
    // A work-lane branch (`work/<issue>-w<workId>`, see src/work/store.ts) means the work reconciler owns the head
    // change. A pull request of that shape must not also be notified here, even when the store has no work row for
    // it (an adopted lane, or a store that was reset), or it would be told twice.
    const sent: Array<{ target: string; text: string }> = [];
    const count = await notifyRereviews({
      config: CONFIG, work: WORK,
      store: {
        listWorks: () => [], recordRereviewNotice: () => true,
        rereviewNoticePending: () => false, rereviewNoticeSent: () => false, markRereviewNoticeSent: () => {},
      } as never,
      mesh: { enqueue: async () => ({ id: "job-x", state: "queued", createdAt: Date.now() }) as never },
      // 230 sits on a work-lane branch, so the work reconciler owns it; 231 is outside the lane and is notified.
      gh: ghOf([reviewRow()], { number: 231 }, [
        [
          restListRow(230, { head: { sha: HEAD, ref: "work/730-w9bda1769d5" } }),
          restListRow(231, { head: { sha: HEAD, ref: "aria/714-per-author-actor" } }),
        ],
      ]),
      notify: async (input) => { sent.push(input); },
      log: () => {},
    });
    expect(count).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("rfcclub/anima#231");
  });

  test("a failing poll backs off per repository instead of retrying every tick", async () => {
    let clock = 1_000_000;
    let calls = 0;
    let failing = true;
    const pollBackoff = new Map<string, { failures: number; retryAt: number }>();
    const deps = {
      config: { ...CONFIG, intervalMs: 300_000 }, work: WORK,
      store: {
        listWorks: () => [], recordRereviewNotice: () => true,
        rereviewNoticePending: () => false, rereviewNoticeSent: () => false, markRereviewNoticeSent: () => {},
      } as never,
      mesh: { enqueue: async () => ({ id: "job-x", state: "queued", createdAt: Date.now() }) as never },
      gh: async () => { calls += 1; if (failing) throw new Error("gh is down"); return "[]"; },
      notify: async () => {},
      log: () => {},
      now: () => clock,
      pollBackoff,
    };
    await notifyRereviews(deps as never);
    expect(calls).toBe(1);
    // The next tick is still inside the backoff window: the repository is not asked again.
    clock += 60_000;
    await notifyRereviews(deps as never);
    expect(calls).toBe(1);
    // Once the window passed, it is asked again; a success clears the backoff.
    clock += 300_000;
    failing = false;
    await notifyRereviews(deps as never);
    expect(calls).toBe(2);
    expect(pollBackoff.size).toBe(0);
  });

  test("a notice already delivered is never sent again, even when the store still calls it pending", async () => {
    // The sent flag is consulted before every send: a store view that still reports the notice pending (a stale
    // read, a second process, a retry after the mesh already took it) must not deliver it twice.
    const sent: Array<{ target: string }> = [];
    const count = await notifyRereviews({
      config: CONFIG, work: WORK,
      store: {
        listWorks: () => [],
        recordRereviewNotice: () => true,
        rereviewNoticePending: () => true,
        rereviewNoticeSent: () => true,
        markRereviewNoticeSent: () => {},
      } as never,
      mesh: { enqueue: async () => ({ id: "job-x", state: "queued", createdAt: Date.now() }) as never },
      gh: ghOf([reviewRow()]),
      notify: async (input) => { sent.push(input); },
      log: () => {},
    });
    expect(count).toBe(0);
    expect(sent).toHaveLength(0);
  });

  test("an outside account and the author are never notified, and a repeated observation sends nothing new", async () => {
    const sent: Array<{ target: string }> = [];
    const seen = new Set<string>();
    const delivered = new Set<string>();
    const store = {
      listWorks: () => [],
      recordRereviewNotice: (input: { login: string }) => (seen.has(input.login) ? false : (seen.add(input.login), true)),
      rereviewNoticePending: (input: { login: string }) => seen.has(input.login) && !delivered.has(input.login),
      rereviewNoticeSent: (input: { login: string }) => delivered.has(input.login),
      markRereviewNoticeSent: (input: { login: string }) => { delivered.add(input.login); },
    };
    const gh = ghOf([
      reviewRow({ id: 1, user: { login: "outside-reviewer", type: "User" } }),
      reviewRow({ id: 2, user: { login: "rfcclub", type: "User" } }),
      reviewRow({ id: 3, user: { login: "pia-gotako[bot]", type: "Bot" } }),
    ]);
    const once = await notifyRereviews({
      config: CONFIG, work: { ...WORK, reviewers: [...WORK.reviewers, { agent: "pia", meshId: "pia-anima-cab0dbd4@host-1", login: "pia-gotako[bot]" }] },
      store: store as never,
      mesh: { enqueue: async () => ({ id: "job-x", state: "queued", createdAt: Date.now() }) as never },
      gh, notify: async (input) => { sent.push(input); }, log: () => {},
    });
    expect(once).toBe(1);
    expect(sent.map((notice) => notice.target)).toEqual(["pia-anima-cab0dbd4@host-1"]);
    const again = await notifyRereviews({
      config: CONFIG, work: { ...WORK, reviewers: [...WORK.reviewers, { agent: "pia", meshId: "pia-anima-cab0dbd4@host-1", login: "pia-gotako[bot]" }] },
      store: store as never,
      mesh: { enqueue: async () => ({ id: "job-x", state: "queued", createdAt: Date.now() }) as never },
      gh, notify: async (input) => { sent.push(input); }, log: () => {},
    });
    expect(again).toBe(0);
    expect(sent).toHaveLength(1);
  });
});

describe("pull request review dispatch", () => {
  const HEAD = "c".repeat(40);
  function pr(number: number, over: Record<string, unknown> = {}) {
    return {
      number, headRefOid: HEAD, isDraft: false, createdAt: "2026-11-01T20:30:00Z",
      author: { login: "rfcclub" }, ...over,
    };
  }

  test("enqueues one review job per open non-draft PR for the independent reviewers", async () => {
    const enqueued: Array<Record<string, any>> = [];
    const count = await dispatchPrReviews({
      config: CONFIG, work: WORK, store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input as Record<string, any>); return { id: "job-r", state: "queued", createdAt: Date.now() } as never; } },
      gh: ownerLabelled(async () => JSON.stringify([pr(230)])),
      log: () => {},
    });
    expect(count).toBe(1);
    expect(enqueued[0]).toMatchObject({
      type: "review",
      target: { repo: "rfcclub/anima", kind: "pr", number: 230, headSha: HEAD },
      idempotencyKey: `review:rfcclub/anima#230@${HEAD}`,
    });
    expect(enqueued[0]!.eligible).toEqual(["cleo-anima-cab0dbd4@host-1"]);
  });

  test("a PR authored by a configured reviewer excludes that reviewer", async () => {
    const enqueued: Array<Record<string, any>> = [];
    await dispatchPrReviews({
      config: CONFIG, work: WORK, store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input as Record<string, any>); return { id: "job-r", state: "queued", createdAt: Date.now() } as never; } },
      gh: ownerLabelled(async () => JSON.stringify([pr(230, { author: { login: "cleo-gotako[bot]" } })])),
      log: () => {},
    });
    expect(enqueued[0]!.excluded).toEqual(["finn-anima-cab0dbd4@host-1", "cleo-anima-cab0dbd4@host-1"]);
  });

  test("draft PRs and PRs tracked by a work are skipped", async () => {
    const enqueued: unknown[] = [];
    const count = await dispatchPrReviews({
      config: CONFIG, work: WORK,
      store: { listWorks: () => [workRecord({ issue: 231, prNumber: 232, state: "in-review" })] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-r", state: "queued", createdAt: Date.now() } as never; } },
      gh: ownerLabelled(async () => JSON.stringify([pr(230, { isDraft: true }), pr(232)])),
      log: () => {},
    });
    expect(count).toBe(0);
    expect(enqueued).toHaveLength(0);
  });

  test("honors the cutoff and the per-poll cap", async () => {
    const enqueued: unknown[] = [];
    const count = await dispatchPrReviews({
      config: { ...CONFIG, maxReviewPerPoll: 2, notBefore: Date.parse("2026-11-01T20:00:00Z") }, work: WORK,
      store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-r", state: "queued", createdAt: Date.now() } as never; } },
      gh: ownerLabelled(async () => JSON.stringify([
        pr(1, { createdAt: "2026-11-01T10:00:00Z" }),
        pr(2), pr(3), pr(4),
      ])),
      log: () => {},
    });
    expect(count).toBe(2);
    expect(enqueued).toHaveLength(2);
  });
});

describe("orca:high-priority", () => {
  const HEAD = "d".repeat(40);
  const HIGH = "orca:high-priority";
  const sink = (enqueued: Array<Record<string, any>>) => ({
    enqueue: async (input: Record<string, unknown>) => { enqueued.push(input); return { id: "job-h", state: "queued", createdAt: Date.now() } as never; },
  });

  test("the label and its priority are exported", () => {
    expect(HIGH_PRIORITY_LABEL).toBe(HIGH);
    expect(HIGH_PRIORITY).toBeGreaterThan(0);
    expect(hasHighPriority([{ name: "x" }, { name: HIGH }])).toBe(true);
    expect(hasHighPriority([{ name: "x" }])).toBe(false);
    expect(hasHighPriority(undefined)).toBe(false);
  });

  test("buildStartWorkJob takes an explicit priority and defaults to -10", () => {
    const base = { repo: "rfcclub/anima", issue: 7, digest: "abcdef123456", authorMeshId: WORK.authorMeshId, now: 1_000 };
    expect(buildStartWorkJob(base).priority).toBe(-10);
    expect(buildStartWorkJob({ ...base, priority: HIGH_PRIORITY }).priority).toBe(HIGH_PRIORITY);
  });

  test("an approved issue with the label is dispatched first, with the high priority", async () => {
    const enqueued: Array<Record<string, any>> = [];
    const count = await dispatchApprovedIssues({
      config: { ...CONFIG, maxPerPoll: 1 }, work: WORK, store: { listWorks: () => [] }, mesh: sink(enqueued),
      gh: ownerLabelled(async () => JSON.stringify([issue(7, "plain"), issue(8, "fast", ["orca:intent", "orca:approved", HIGH])])),
      log: () => {}, now: () => 1_000,
    });
    expect(count).toBe(1);
    expect(enqueued[0]).toMatchObject({ type: "start-work", target: { number: 8 }, priority: HIGH_PRIORITY });
  });

  test("the shared per-poll cap goes to a labelled issue even when it sits in a later repository", async () => {
    const enqueued: Array<Record<string, any>> = [];
    const count = await dispatchApprovedIssues({
      config: { ...CONFIG, repos: ["rfcclub/anima", "rfcclub/other"], maxPerPoll: 1 }, work: WORK,
      store: { listWorks: () => [] }, mesh: sink(enqueued),
      gh: ownerLabelled(async (args) => JSON.stringify(args.includes("rfcclub/other")
        ? [issue(9, "fast", ["orca:intent", "orca:approved", HIGH])]
        : [issue(7, "plain")])),
      log: () => {}, now: () => 1_000,
    });
    expect(count).toBe(1);
    expect(enqueued[0]).toMatchObject({ target: { repo: "rfcclub/other", number: 9 }, priority: HIGH_PRIORITY });
  });

  test("the shared per-poll cap goes to a labelled intent and a labelled PR in a later repository", async () => {
    const intents: Array<Record<string, any>> = [];
    await dispatchIntentReviews({
      config: { ...CONFIG, repos: ["rfcclub/anima", "rfcclub/other"], maxIntentPerPoll: 1 }, work: WORK,
      store: { listWorks: () => [] }, mesh: sink(intents),
      gh: async (args) => JSON.stringify(args.includes("rfcclub/other")
        ? [issue(9, "fast", ["orca:intent", HIGH])] : [issue(7, "plain", ["orca:intent"])]),
      log: () => {},
    });
    expect(intents[0]).toMatchObject({ target: { repo: "rfcclub/other", number: 9 }, priority: HIGH_PRIORITY });

    const reviews: Array<Record<string, any>> = [];
    const pr = (number: number, labels: string[]) => ({
      number, headRefOid: HEAD, isDraft: false, createdAt: "2026-11-01T20:30:00Z",
      author: { login: "rfcclub" }, labels: labels.map((name) => ({ name })),
    });
    await dispatchPrReviews({
      config: { ...CONFIG, reviewRepos: ["rfcclub/anima", "rfcclub/other"], maxReviewPerPoll: 1 }, work: WORK,
      store: { listWorks: () => [] }, mesh: sink(reviews),
      gh: async (args) => JSON.stringify(args.includes("rfcclub/other") ? [pr(9, [HIGH])] : [pr(7, [])]),
      log: () => {},
    });
    expect(reviews[0]).toMatchObject({ target: { repo: "rfcclub/other", number: 9 }, priority: HIGH_PRIORITY });
  });

  test("a labelled blocked work is still deferred while other works hold the backlog slots", async () => {
    const body = "blocked and fast";
    const logs = logLines();
    const enqueued: Array<Record<string, any>> = [];
    await dispatchApprovedIssues({
      config: CONFIG, work: WORK,
      store: {
        listWorks: () => [
          workRecord({ workId: "wblocked0001", issue: 7, state: "blocked", approvedDigest: issueDigest(body),
            sessionsUsed: 2, root: dir, blockedReason: "execution time limit reached",
            caps: { maxContinuations: 3 } as WorkRecord["caps"] }),
          workRecord({ workId: "wrunning0001", issue: 21, state: "running", approvedDigest: "111111111111" }),
          workRecord({ workId: "wrunning0002", issue: 22, state: "running", approvedDigest: "222222222222" }),
        ],
      },
      mesh: sink(enqueued),
      gh: ownerLabelled(async () => JSON.stringify([issue(7, body, ["orca:intent", "orca:approved", HIGH])])),
      log: (level, message, fields) => logs.push({ level, message, fields }),
      now: () => 1_000,
    });
    expect(enqueued).toHaveLength(0);
    expect(logs.some((line) => line.message === "blocked work continuation deferred: other works are in flight")).toBe(true);
  });

  test("an approved issue without the label keeps priority -10", async () => {
    const enqueued: Array<Record<string, any>> = [];
    await dispatchApprovedIssues({
      config: CONFIG, work: WORK, store: { listWorks: () => [] }, mesh: sink(enqueued),
      gh: ownerLabelled(async () => JSON.stringify([issue(7, "plain")])), log: () => {}, now: () => 1_000,
    });
    expect(enqueued[0]!.priority).toBe(-10);
  });

  test("an unapproved intent with the label is reviewed first, with the high priority", async () => {
    const enqueued: Array<Record<string, any>> = [];
    const count = await dispatchIntentReviews({
      config: { ...CONFIG, maxIntentPerPoll: 1 }, work: WORK, store: { listWorks: () => [] }, mesh: sink(enqueued),
      gh: ownerLabelled(async () => JSON.stringify([issue(7, "plain", ["orca:intent"]), issue(8, "fast", ["orca:intent", HIGH])])),
      log: () => {},
    });
    expect(count).toBe(1);
    expect(enqueued[0]).toMatchObject({ type: "review-intent", target: { number: 8 }, priority: HIGH_PRIORITY });
  });

  test("an open PR with the label is reviewed first, with the high priority", async () => {
    const enqueued: Array<Record<string, any>> = [];
    const calls: string[][] = [];
    const pr = (number: number, labels: string[]) => ({
      number, headRefOid: HEAD, isDraft: false, createdAt: "2026-11-01T20:30:00Z",
      author: { login: "rfcclub" }, labels: labels.map((name) => ({ name })),
    });
    const count = await dispatchPrReviews({
      config: { ...CONFIG, maxReviewPerPoll: 1 }, work: WORK, store: { listWorks: () => [] }, mesh: sink(enqueued),
      gh: async (args) => { calls.push(args); return JSON.stringify([pr(1, []), pr(2, [HIGH])]); },
      log: () => {},
    });
    expect(count).toBe(1);
    expect(calls[0]!.join(" ")).toContain("labels");
    expect(enqueued[0]).toMatchObject({ type: "review", target: { number: 2 }, priority: HIGH_PRIORITY });
  });

  test("a PR without the label keeps the default review priority", async () => {
    const enqueued: Array<Record<string, any>> = [];
    await dispatchPrReviews({
      config: CONFIG, work: WORK, store: { listWorks: () => [] }, mesh: sink(enqueued),
      gh: ownerLabelled(async () => JSON.stringify([{ number: 1, headRefOid: HEAD, isDraft: false, createdAt: "2026-11-01T20:30:00Z", author: { login: "rfcclub" }, labels: [] }])),
      log: () => {},
    });
    expect(enqueued[0]!.priority ?? 0).toBe(0);
  });
});
