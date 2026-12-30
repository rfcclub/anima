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
  issueStillNeedsWork,
  loadPipelineConfig,
  verifyAssigneeDispatch,
  type PipelineConfig,
} from "../../src/mesh-jobs/pipeline";
import { issueDigest12 } from "../../src/work/approval";
import { approvalMarker, objectionMarker, ownerGrantLabelMarker, revisionMarker } from "../../src/mesh-jobs/intent-quorum";
import type { IssueClaimPort } from "../../src/work/issue-claims";
import type { MeshJobsWorkConfig } from "../../src/mesh-jobs/config";
import { DEFAULT_PROVIDED_CAPS } from "../../src/work/lane";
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
  providedClaimers: [],
  providedCaps: DEFAULT_PROVIDED_CAPS,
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
function ownerGrant(entry: { title?: string; body?: string }): string {
  return JSON.stringify({
    id: 900, user: { login: "github-actions[bot]" }, html_url: "u",
    body: `The owner applied the approval label to this revision by hand.\n\n${ownerGrantLabelMarker(intentRevision(entry.title ?? "", entry.body ?? ""))}`,
  });
}

/**
 * A gh stub for the dispatcher: the issue list, the per-issue label read taken right before an enqueue, and the
 * per-issue comment read the approval decision takes. The label names no text, so the comment read answers the one
 * approval a label alone carries: the installed workflow's record of the owner's own hand grant for that text (#780).
 */
function ghList(issues: Array<{ number: number; title?: string; labels: Array<{ name: string }>; body?: string }>, labelsNow?: (number: number) => string[] | "unreadable") {
  return async (args: string[]): Promise<string> => {
    if (args[0] === "api" && /^repos\/.+\/issues\/\d+$/.test(args[1] ?? "")) {
      const number = Number(args[1]!.split("/").pop());
      const now = labelsNow ? labelsNow(number) : (issues.find((entry) => entry.number === number)?.labels ?? []).map((label) => label.name);
      if (now === "unreadable") throw new Error("gh: HTTP 502");
      return JSON.stringify(now);
    }
    if (args[0] === "api" && /^repos\/.+\/issues\/\d+\/comments/.test(args[1] ?? "")) {
      const number = Number(/\/issues\/(\d+)\//.exec(args[1] ?? "")?.[1]);
      const found = issues.find((entry) => entry.number === number);
      return found && typeof found.body === "string" ? ownerGrant(found) : "";
    }
    return JSON.stringify(issues);
  };
}

/**
 * A gh stub for the intent poll: the issue list, and an empty comment read (no reviewer has decided yet). The
 * comments read is a separate paginated call now, so a fake that answered it with the list would look like a
 * malformed decision read (#780).
 */
function intentGh(issues: unknown[]): (args: string[]) => Promise<string> {
  return async (args: string[]) => {
    if (args[0] === "api" && /\/issues\/\d+\/comments/.test(args[1] ?? "")) return "";
    return JSON.stringify(issues);
  };
}

function workRecord(overrides: Partial<WorkRecord> = {}): WorkRecord {
  return {
    workId: "w13873f3ae3", repo: "rfcclub/anima", issue: 7, lane: "anima", approvedDigest: "abcdef123456",
    author: "finn", provider: "agnes", model: "agnes-3.0-flash", profile: null, state: "accepted",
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
      issueLabel: "orca:approved", intentLabel: "orca:intent", parkedLabel: "orca:backlog",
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

  test("a custom parked label is parsed and invalid ones are refused", () => {
    write({ repos: ["rfcclub/anima"], notBefore: "2026-11-01T20:00:00Z", parkedLabel: "orca:parked" });
    expect(loadPipelineConfig(path)!.parkedLabel).toBe("orca:parked");
    write({ repos: ["rfcclub/anima"], notBefore: "2026-11-01T20:00:00Z", parkedLabel: "bad label" });
    expect(errorOf(() => loadPipelineConfig(path))).toContain("parkedLabel");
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
      gh: ghList([issue(7, "body")]),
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
      gh: ghList([issue(7, "body")]),
      log: () => {},
      now: () => 1_000,
    });
    expect(enqueued[0]!.eligible).toEqual([WORK.authorMeshId, "jade@anima"]);
  });

  test("a configured parked label keeps an approved issue from starting", async () => {
    const enqueued: unknown[] = [];
    const config = { ...CONFIG, parkedLabel: "orca:hold" };
    // Both issues carry the parked label check's own snapshot; the dispatched one still needs the approval evidence
    // bound to its revision, so the stub answers the comment read too (rfcclub/anima#780).
    const count = await dispatchApprovedIssues({
      config, work: WORK,
      store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1", state: "queued", createdAt: Date.now() } as never; } },
      gh: ghList([
        issue(7, "body", ["orca:approved", "orca:hold"]),
        issue(8, "other", ["orca:approved"]),
      ]),
      log: () => {}, now: () => 1_000,
    });
    // Only the issue the custom label does not park starts; the default label would have let both through.
    expect(count).toBe(1);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toMatchObject({ target: { number: 8 } });
  });

  test("skips an issue whose work is still active", async () => {
    const enqueued: unknown[] = [];
    const count = await dispatchApprovedIssues({
      config: CONFIG, work: WORK,
      store: { listWorks: () => [workRecord({ issue: 7, state: "in-review" })] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1", state: "queued", createdAt: Date.now() } as never; } },
      gh: ghList([issue(7, "body")]),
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
      gh: ghList([issue(7, body)]),
      log: () => {},
    });
    expect(count).toBe(0);
    expect(enqueued).toHaveLength(0);

    const changed = await dispatchApprovedIssues({
      config: CONFIG, work: WORK,
      store: { listWorks: () => [workRecord({ issue: 7, state: "blocked", approvedDigest: issueDigest(body) })] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-2", state: "queued", createdAt: Date.now() } as never; } },
      gh: ghList([issue(7, "different body")]),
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
      gh: ghList([issue(7, body)]),
      log: () => {},
    });
    expect(count).toBe(0);
    expect(enqueued).toHaveLength(0);
  });

  test("an existing work is recognized whatever the case or length of its stored digest", async () => {
    // `store.sameApproval` and the lane read compare the 12-char prefix without regard to case; dispatch must agree,
    // or a stored digest that differs only in case or truncation starts a duplicate work (rfcclub/anima#801 review).
    const body = "accepted body";
    const digest = issueDigest(body);
    for (const stored of [digest.toUpperCase(), `${digest}${"0".repeat(52)}`]) {
      const enqueued: unknown[] = [];
      const count = await dispatchApprovedIssues({
        config: CONFIG, work: WORK,
        store: { listWorks: () => [workRecord({ issue: 7, state: "accepted", approvedDigest: stored })] },
        mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1", state: "queued", createdAt: Date.now() } as never; } },
        gh: async () => JSON.stringify([issue(7, body)]),
        log: () => {},
      });
      expect(count).toBe(0);
      expect(enqueued).toHaveLength(0);
    }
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
        gh: ghList([issue(7, body)]),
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
        gh: ghList([issue(7, body)]),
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
        gh: ghList([issue(7, body)]),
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
        gh: ghList([issue(7, body)]),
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
        gh: ghList([issue(7, body)]),
        log: () => {}, now: () => 1_000,
      });
      expect(keys).toEqual([`work:rfcclub/anima#7:${digest}`, `work:rfcclub/anima#7:${digest}:r1`]);
      expect(count).toBe(1);

      const exhausted: string[] = [];
      const none = await dispatchApprovedIssues({
        config: CONFIG, work: WORK, store,
        mesh: { getJob: async () => ({ claims: [] }) as never, enqueue: async (input: Record<string, unknown>) => { exhausted.push(String(input.idempotencyKey)); return { id: "dead", state: "expired", createdAt: 0 } as never; } },
        gh: ghList([issue(7, body)]),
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
        gh: ghList([issue(7, body)]),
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
        gh: ghList([issue(7, body)]),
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
        gh: ghList([issue(7, body), issue(8, body)]),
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
        gh: ghList([issue(7, body)]),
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
        gh: ghList([issue(7, body)]),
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
        gh: ghList([issue(7, body)]),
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
        gh: ghList([issue(7, body)]),
        log: () => {}, now: () => 1_000,
      });
      expect(recorded).toHaveLength(0);
    });

    test("a getJob failure on a healthy queued job does not hide the dispatch", async () => {
      const { store } = fakeStore([]);
      const count = await dispatchApprovedIssues({
        config: CONFIG, work: WORK, store,
        mesh: { getJob: async () => { throw new Error("gateway read failed"); }, enqueue: async () => ({ id: "fresh", state: "queued", createdAt: 1_000 }) as never },
        gh: ghList([issue(7, body)]),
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
        gh: ghList([issue(7, body)]),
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
          gh: ghList([issue(7, "body")]), log: () => {}, now: () => 1_000,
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
          gh: ghList([issue(7, "body")]), log: () => {}, now: () => 1_000,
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
        gh: ghList([issue(7, "body")]),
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
        gh: ghList([issue(7, "body")]),
        log: () => {},
        now: () => 1_000,
      });
      expect(count).toBe(1);
      expect(enqueued).toHaveLength(1);
    });

    test("a revise carried by an extra author leaves idle authors eligible, and defers only when every author is busy (#716)", async () => {
      const multiWork = { ...WORK, extraAuthors: [{ agent: "jade", meshId: "jade@anima" }] };
      const enqueued: Array<Record<string, unknown>> = [];
      const count = await dispatchApprovedIssues({
        config: CONFIG, work: multiWork,
        store: { listWorks: () => [revising({ author: "jade" })] },
        mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1", state: "queued", createdAt: Date.now() } as never; } },
        gh: ghList([issue(7, "body")]),
        log: () => {},
        now: () => 1_000,
      });
      expect(count).toBe(1);
      expect(enqueued).toHaveLength(1);
      expect(enqueued[0]!.eligible).toEqual([WORK.authorMeshId, "jade@anima"]);

      const deferred: unknown[] = [];
      const deferredCount = await dispatchApprovedIssues({
        config: CONFIG, work: multiWork,
        store: { listWorks: () => [revising({ author: "finn" }), revising({ workId: "w2222222222", author: "jade", issue: 8, prNumber: 13 })] },
        mesh: { enqueue: async (input) => { deferred.push(input); return { id: "job-2", state: "queued", createdAt: Date.now() } as never; } },
        gh: ghList([issue(7, "body")]),
        log: () => {},
        now: () => 1_000,
      });
      expect(deferredCount).toBe(0);
      expect(deferred).toHaveLength(0);
    });

    test("a blocked work re-armed by pre-dispatch reconciliation defers the start", async () => {
      const enqueued: unknown[] = [];
      let current = revising({ state: "blocked", blockedReason: "sessions exhausted (3 of 3 used)" });
      const count = await dispatchApprovedIssues({
        config: CONFIG, work: WORK,
        store: { listWorks: () => [current] },
        beforeIssueDispatch: async () => { current = revising(); },
        mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1", state: "queued", createdAt: Date.now() } as never; } },
        gh: ghList([issue(7, "body")]),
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
        gh: ghList([issue(7, "body")]),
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
        gh: ghList([issue(7, "body")]),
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
        gh: ghList([issue(7, "body")]),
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
      gh: ghList([
        issue(7, "old", undefined, "2026-11-01T10:00:00Z"),
        issue(8, "new", undefined, "2026-11-01T13:00:00Z"),
      ]),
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
      gh: ghList([1, 2, 3, 4, 5].map((n) => issue(n, `body ${n}`))),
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
      gh: ghList([issue(7, "body", ["orca:intent"])]),
      log: () => {},
    });
    expect(enqueued).toHaveLength(0);
  });

  test("skips an approved issue that carries the assigned label (given directly to an agent)", async () => {
    const enqueued: Array<{ target?: { number?: number } }> = [];
    const count = await dispatchApprovedIssues({
      config: CONFIG, work: WORK,
      store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input as never); return { id: "job-1", state: "queued", createdAt: Date.now() } as never; } },
      gh: ghList([
        issue(7, "body", ["orca:intent", "orca:approved", "orca:assigned"]),
        issue(8, "body", ["orca:intent", "orca:approved"]),
      ]),
      log: () => {},
    });
    expect(count).toBe(1);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toMatchObject({ target: { number: 8 } });
  });

  test("removing the assigned label hands the issue to the lane again", async () => {
    const enqueued: unknown[] = [];
    let assigned = true;
    const labels = () => ["orca:intent", "orca:approved", ...(assigned ? ["orca:assigned"] : [])];
    const run = () => dispatchApprovedIssues({
      config: CONFIG, work: WORK,
      store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1", state: "queued", createdAt: Date.now() } as never; } },
      gh: async (args) => ghList([issue(7, "body", labels())])(args),
      log: () => {},
    });
    expect(await run()).toBe(0);
    assigned = false;
    expect(await run()).toBe(1);
    expect(enqueued).toHaveLength(1);
  });

  test("an assignment made after the list was read but before the enqueue stops the job", async () => {
    const enqueued: unknown[] = [];
    const count = await dispatchApprovedIssues({
      config: CONFIG, work: WORK,
      store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1", state: "queued", createdAt: Date.now() } as never; } },
      gh: ghList([issue(8, "body", ["orca:intent", "orca:approved"])], () => ["orca:intent", "orca:approved", "orca:assigned"]),
      log: () => {},
    });
    expect(count).toBe(0);
    expect(enqueued).toHaveLength(0);
  });

  test("unreadable labels at the enqueue fail closed", async () => {
    const enqueued: unknown[] = [];
    const count = await dispatchApprovedIssues({
      config: CONFIG, work: WORK,
      store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1", state: "queued", createdAt: Date.now() } as never; } },
      gh: ghList([issue(8, "body")], () => "unreadable"),
      log: () => {},
    });
    expect(count).toBe(0);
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
      gh: ghList([issue(7, "a"), issue(8, "b")]),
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
      reviewerMeshId: "cleo@anima", authorMeshId: WORK.authorMeshId, now: 1_000,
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
    // It is a hash of the arguments, not a constant: a fixed value would still match the one above for this input,
    // but the dispatcher would then never agree with the tool on any other revision (#783 review).
    expect(intentRevision("title", "body edited")).not.toBe(intentRevision("title", "body"));
    expect(intentRevision("other title", "body")).not.toBe(intentRevision("title", "body"));
    expect(intentRevision("title", "body edited")).toBe(
      createHash("sha256").update("title\nbody edited").digest("hex").slice(0, 12),
    );
  });

  test("enqueues one review-intent job for an unapproved intent", async () => {
    const enqueued: Array<Record<string, any>> = [];
    const count = await dispatchIntentReviews({
      config: CONFIG, work: WORK, store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input as Record<string, any>); return { id: "job-i", state: "queued", createdAt: Date.now() } as never; } },
      gh: intentGh([issue(7, "body", ["orca:intent"])]),
      log: () => {},
    });
    expect(count).toBe(1);
    expect(enqueued[0]).toMatchObject({ type: "review-intent", target: { repo: "rfcclub/anima", kind: "issue", number: 7 } });
  });

  test("an intent authored by a configured reviewer excludes that reviewer", async () => {
    const enqueued: Array<Record<string, any>> = [];
    const authored = { ...issue(7, "body", ["orca:intent"]), author: { login: "cleo-gotako[bot]" } };
    // One reviewer at a time (#780): the author's own account is never dispatched, so pia is the one offered here.
    const TWO = { ...WORK, reviewers: [
      ...WORK.reviewers,
      { agent: "pia", meshId: "pia-anima-cab0dbd4@host-1", login: "pia-gotako[bot]" },
    ] };
    await dispatchIntentReviews({
      config: CONFIG, work: TWO, store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input as Record<string, any>); return { id: "job-i", state: "queued", createdAt: Date.now() } as never; } },
      gh: intentGh([authored]),
      log: () => {},
    });
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.excluded).toEqual(["finn-anima-cab0dbd4@host-1", "cleo-anima-cab0dbd4@host-1"]);
  });

  test("decides against the union of the runtime roster and the default-branch actor list (#780 review)", async () => {
    // The lane's configured reviewer list and `openspec/actors.yaml` on the default branch are read in different
    // places. Each side counted only its own list before, so a login approving on one side was invisible to the other.
    const enqueued: Array<Record<string, any>> = [];
    const logs: Array<{ message: string; fields?: Record<string, unknown> }> = [];
    const TWO = { ...WORK, reviewers: [
      ...WORK.reviewers,
      { agent: "pia", meshId: "pia-anima-cab0dbd4@host-1", login: "pia-gotako[bot]" },
    ] };
    const approval = (login: string) => JSON.stringify({
      id: 1, user: { login }, html_url: "u",
      body: `Approved.\n\n<!-- anima-approval:${intentRevision("issue 7", "body")} -->`,
    });
    const gh = async (args: string[]) => {
      if (args[0] === "api" && args[1]?.includes("/contents/")) {
        return "reviewers:\n  - login: cleo-gotako[bot]\n  - login: jade-gotako[bot]\n";
      }
      if (args[0] === "api" && /\/issues\/\d+\/comments/.test(args[1] ?? "")) {
        // cleo is configured and on the branch; jade is only on the branch.
        return `${approval("cleo-gotako[bot]")}\n${approval("jade-gotako[bot]")}`;
      }
      return JSON.stringify([issue(7, "body", ["orca:intent"])]);
    };
    const count = await dispatchIntentReviews({
      config: CONFIG, work: TWO, store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input as Record<string, any>); return { id: "job-i", state: "queued", createdAt: Date.now() } as never; } },
      gh, log: (_level, message, fields) => logs.push({ message, fields }),
    });
    // The two approvals are a quorum on the joined roster, so no further reviewer is spent, even though the runtime
    // roster alone sees only one of them.
    expect(count).toBe(0);
    expect(enqueued).toHaveLength(0);
    expect(logs.some((line) => line.message === "intent review finished for this revision")).toBe(true);
    const mismatch = logs.find((line) => line.message === "intent reviewer roster differs from the default branch");
    expect(mismatch?.fields).toMatchObject({ configuredOnly: ["pia-gotako[bot]"], branchOnly: ["jade-gotako[bot]"] });
  });

  // `gh api --paginate --jq '.[]'` prints an indented object across many lines, and a line-split read threw on the
  // first fragment: every intent with comments was skipped (rfcclub/anima#783 review).
  test("reads pretty-printed comments, so a quorum on the issue ends the revision", async () => {
    const OTHER = { ...WORK, reviewers: [
      ...WORK.reviewers,
      { agent: "pia", meshId: "pia-anima-cab0dbd4@host-1", login: "pia-gotako[bot]" },
    ] };
    const revision = intentRevision("issue 7", "body");
    const approval = (login: string) => JSON.stringify({
      id: 1, user: { login }, html_url: "u",
      body: `Approved.\n\n${approvalMarker(revision, login)}`,
    }, null, 2);
    const enqueued: unknown[] = [];
    const errors: string[] = [];
    const count = await dispatchIntentReviews({
      config: CONFIG, work: OTHER, store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-i", state: "queued", createdAt: Date.now() } as never; } },
      gh: async (args) => {
        if (args[0] === "api" && /\/issues\/\d+\/comments/.test(args[1] ?? "")) {
          return `${approval("cleo-gotako[bot]")}\n${approval("pia-gotako[bot]")}`;
        }
        return JSON.stringify([issue(7, "body", ["orca:intent"])]);
      },
      log: (level, message) => { if (level === "error") errors.push(message); },
    });
    expect(errors).toEqual([]);
    expect(count).toBe(0);
    expect(enqueued).toHaveLength(0);
  });

  // GitHub keeps an edited comment at its original position, so only `updated_at` says when the reviewer last spoke:
  // without it an objection edited into an old comment is read as the approval it used to be (#783 review).
  test("an edit that turns an old approval into an objection is the reviewer's last word", async () => {
    const OTHER = { ...WORK, reviewers: [
      ...WORK.reviewers,
      { agent: "pia", meshId: "pia-anima-cab0dbd4@host-1", login: "pia-gotako[bot]" },
    ] };
    const revision = intentRevision("issue 7", "body");
    const comments = [
      // Position 0, edited last: the reviewer's latest word is a "not ready".
      JSON.stringify({
        id: 1, user: { login: "cleo-gotako[bot]" }, html_url: "u1", updated_at: "2026-11-01T12:00:00Z",
        body: `Not ready after all.\n\n${revisionMarker(revision)}\n${objectionMarker(revision)}`,
      }),
      // Position 1, written earlier than that edit: an approval that no longer stands.
      JSON.stringify({
        id: 2, user: { login: "cleo-gotako[bot]" }, html_url: "u2", updated_at: "2026-11-01T10:00:00Z",
        body: `Approved.\n\n${approvalMarker(revision, "cleo-gotako[bot]")}`,
      }),
    ];
    const enqueued: unknown[] = [];
    const logs: Array<{ message: string; fields?: Record<string, unknown> }> = [];
    const count = await dispatchIntentReviews({
      config: CONFIG, work: OTHER, store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-i", state: "queued", createdAt: Date.now() } as never; } },
      gh: async (args) => {
        if (args[0] === "api" && /\/issues\/\d+\/comments/.test(args[1] ?? "")) return comments.join("\n");
        return JSON.stringify([issue(7, "body", ["orca:intent"])]);
      },
      log: (_level, message, fields) => logs.push({ message, fields }),
    });
    expect(count).toBe(0);
    expect(enqueued).toHaveLength(0);
    expect(logs.find((line) => line.message === "intent review finished for this revision")?.fields?.reason).toBe("not-ready");
  });

  // The issue dispatcher reads the same comments through the same reader: a pretty-printed approval quorum must admit
  // work instead of being skipped as an unreadable evidence read (rfcclub/anima#783 review).
  test("dispatchApprovedIssues reads pretty-printed approval comments", async () => {
    const OTHER = { ...WORK, reviewers: [
      ...WORK.reviewers,
      { agent: "pia", meshId: "pia-anima-cab0dbd4@host-1", login: "pia-gotako[bot]" },
    ] };
    const revision = intentRevision("issue 7", "body");
    const approval = (login: string) => JSON.stringify({
      id: 1, user: { login }, html_url: "u",
      body: `Approved.\n\n${approvalMarker(revision, login)}`,
    }, null, 2);
    const enqueued: Array<Record<string, unknown>> = [];
    const errors: string[] = [];
    const count = await dispatchApprovedIssues({
      config: CONFIG, work: OTHER, store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1", state: "queued", createdAt: Date.now() } as never; } },
      gh: async (args) => {
        if (args[0] === "api" && /\/issues\/\d+\/comments/.test(args[1] ?? "")) {
          return `${approval("cleo-gotako[bot]")}\n${approval("pia-gotako[bot]")}`;
        }
        if (args[0] === "api" && /^repos\/.+\/issues\/\d+$/.test(args[1] ?? "")) return JSON.stringify(["orca:intent", "orca:approved"]);
        return JSON.stringify([issue(7, "body")]);
      },
      log: (level, message) => { if (level === "error") errors.push(message); },
      now: () => 1_000,
    });
    expect(errors).toEqual([]);
    expect(count).toBe(1);
    expect(enqueued[0]).toMatchObject({ type: "start-work", target: { repo: "rfcclub/anima", kind: "issue", number: 7 } });
  });

  test("does not re-review an already approved intent", async () => {
    const enqueued: unknown[] = [];
    const count = await dispatchIntentReviews({
      config: CONFIG, work: WORK, store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-i", state: "queued", createdAt: Date.now() } as never; } },
      gh: async () => JSON.stringify([issue(7, "body", ["orca:intent", "orca:approved"])]),
      log: () => {},
    });
    expect(count).toBe(0);
    expect(enqueued).toHaveLength(0);
  });

  test("caps intent-review jobs per poll and honors the cutoff", async () => {
    const enqueued: unknown[] = [];
    const count = await dispatchIntentReviews({
      config: { ...CONFIG, maxIntentPerPoll: 2, notBefore: Date.parse("2026-11-01T12:00:00Z") }, work: WORK,
      store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-i", state: "queued", createdAt: Date.now() } as never; } },
      gh: async () => JSON.stringify([
        issue(1, "old", ["orca:intent"], "2026-11-01T10:00:00Z"),
        issue(2, "a", ["orca:intent"], "2026-11-01T13:00:00Z"),
        issue(3, "b", ["orca:intent"], "2026-11-01T13:00:00Z"),
        issue(4, "c", ["orca:intent"], "2026-11-01T13:00:00Z"),
      ]),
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
      gh: async () => JSON.stringify([issue(7, "body", ["orca:intent"])]),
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
      gh: async () => JSON.stringify([issue(7, body, ["orca:intent"])]),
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
      gh: async () => JSON.stringify([issue(7, "body", ["orca:intent"])]),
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
      gh: async () => JSON.stringify([issue(7, "body", ["orca:intent"])]),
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
      gh: async () => JSON.stringify([issue(7, "body", ["orca:intent"])]),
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
      gh: async () => JSON.stringify([issue(7, "body", ["orca:intent"]), issue(8, "other", ["orca:intent"])]),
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
      gh: async () => JSON.stringify([issue(7, "body", ["orca:intent"])]),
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
      id: 1, state: "APPROVED", commit_id: HEAD0, user: { login: "cleo-gotako[bot]", type: "Bot" },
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

  test("a standing change request gets no notice, because a review job replaces it (rfcclub/anima#953)", async () => {
    const sent: unknown[] = [];
    const store = {
      listWorks: () => [], recordRereviewNotice: () => true, rereviewNoticePending: () => false,
      rereviewNoticeSent: () => false, markRereviewNoticeSent: () => {},
    } as never;
    const mesh = { enqueue: async () => ({ id: "job-x", state: "queued", createdAt: Date.now() }) as never };
    const run = (config: PipelineConfig) => notifyRereviews({
      config, work: WORK, store, mesh, gh: ghOf([reviewRow({ state: "CHANGES_REQUESTED" })]), notify: async (input) => { sent.push(input); }, log: () => {},
    });
    expect(await run(CONFIG)).toBe(0);
    expect(sent).toHaveLength(0);
    // Assignee mode queues jobs for assigned pull requests only, so the notice still goes out there.
    expect(await run({ ...CONFIG, dispatchMode: "assignee" })).toBe(1);
  });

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
    expect(sent[0]!.text).toContain("you approved");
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
  const TWO: MeshJobsWorkConfig = {
    ...WORK,
    reviewers: [...WORK.reviewers, { agent: "pia", meshId: "pia-anima-cab0dbd4@host-1", login: "pia-gotako[bot]" }],
  };
  const standing = (over: Record<string, unknown> = {}) => ({
    id: 1, state: "CHANGES_REQUESTED", commit_id: "e".repeat(40), user: { login: "cleo-gotako[bot]", type: "Bot" },
    html_url: "", submitted_at: "2026-11-01T20:00:00Z", body: "", ...over,
  });
  const ghWithReviews = (reviews: unknown[]) => async (args: string[]) =>
    args[0] === "api" ? reviews.map((review) => JSON.stringify(review)).join("\n") : JSON.stringify([pr(230)]);
  const sinkJobs = (enqueued: Array<Record<string, any>>) => ({
    enqueue: async (input: Record<string, unknown>) => { enqueued.push(input); return { id: "job-r", state: "queued", createdAt: Date.now() } as never; },
  });

  test("a reviewer whose change request stands on an earlier head gets its own review job (rfcclub/anima#953)", async () => {
    const enqueued: Array<Record<string, any>> = [];
    const count = await dispatchPrReviews({
      config: CONFIG, work: TWO, store: { listWorks: () => [] },
      mesh: sinkJobs(enqueued),
      gh: ghWithReviews([standing()]),
      log: () => {},
    });
    expect(count).toBe(1);
    // Nobody new joins a pull request whose change request already has its holder (two reviewers at most).
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toMatchObject({
      slots: 1, eligible: ["cleo-anima-cab0dbd4@host-1"],
      target: { repo: "rfcclub/anima", kind: "pr", number: 230, headSha: HEAD },
      idempotencyKey: `review:rfcclub/anima#230@${HEAD}:reviewer:cleo-anima-cab0dbd4@host-1`,
      priority: 200,
    });
  });

  test("an earlier approval, or a change request on the current head, adds no extra job", async () => {
    // The approver is asked again with the second reviewer; a holder who already decided on this head is not.
    for (const [review, asked] of [[standing({ state: "APPROVED" }), ["cleo", "pia"]], [standing({ commit_id: HEAD }), ["pia"]]] as const) {
      const enqueued: Array<Record<string, any>> = [];
      await dispatchPrReviews({
        config: CONFIG, work: TWO, store: { listWorks: () => [] },
        mesh: sinkJobs(enqueued), gh: ghWithReviews([review]), log: () => {},
      });
      expect(enqueued.map((job) => job.idempotencyKey)).toEqual(
        asked.map((name) => `review:rfcclub/anima#230@${HEAD}:reviewer:${name}-anima-cab0dbd4@host-1`),
      );
    }
  });

  test("an unreadable review list still dispatches; a failed targeted job is left for the next tick", async () => {
    for (const failure of ["reviews", "enqueue"]) {
      const enqueued: Array<Record<string, any>> = [];
      await dispatchPrReviews({
        config: CONFIG, work: TWO, store: { listWorks: () => [] },
        mesh: {
          enqueue: async (input: Record<string, any>) => {
            if (failure === "enqueue" && input.slots === 1 && input.eligible.length === 1) throw new Error("gateway down");
            enqueued.push(input);
            return { id: "job-r", state: "queued", createdAt: Date.now() } as never;
          },
        },
        gh: failure === "reviews"
          ? async (args: string[]) => { if (args.join(" ").includes("/reviews")) throw new Error("gh down"); if (args[0] === "api") return ""; return JSON.stringify([pr(230)]); }
          : ghWithReviews([standing()]),
        log: () => {},
      });
      // Unreadable reviews: the pair is chosen as for a new pull request. A failed job is retried next tick.
      expect(enqueued).toHaveLength(failure === "reviews" ? 2 : 0);
    }
  });

  test("enqueues one review job per open non-draft PR for the independent reviewers", async () => {
    const enqueued: Array<Record<string, any>> = [];
    const count = await dispatchPrReviews({
      config: CONFIG, work: WORK, store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input as Record<string, any>); return { id: "job-r", state: "queued", createdAt: Date.now() } as never; } },
      gh: async () => JSON.stringify([pr(230)]),
      log: () => {},
    });
    expect(count).toBe(1);
    expect(enqueued[0]).toMatchObject({
      type: "review",
      target: { repo: "rfcclub/anima", kind: "pr", number: 230, headSha: HEAD },
      idempotencyKey: `review:rfcclub/anima#230@${HEAD}:reviewer:cleo-anima-cab0dbd4@host-1`,
    });
    expect(enqueued[0]!.eligible).toEqual(["cleo-anima-cab0dbd4@host-1"]);
  });

  test("a PR authored by a configured reviewer excludes that reviewer", async () => {
    const enqueued: Array<Record<string, any>> = [];
    await dispatchPrReviews({
      config: CONFIG, work: TWO, store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input as Record<string, any>); return { id: "job-r", state: "queued", createdAt: Date.now() } as never; } },
      gh: async () => JSON.stringify([pr(230, { author: { login: "cleo-gotako[bot]" } })]),
      log: () => {},
    });
    expect(enqueued[0]!.eligible).toEqual(["pia-anima-cab0dbd4@host-1"]);
    expect(enqueued[0]!.excluded).toEqual(["finn-anima-cab0dbd4@host-1", "cleo-anima-cab0dbd4@host-1"]);
  });

  test("draft PRs and PRs tracked by a work are skipped", async () => {
    const enqueued: unknown[] = [];
    const count = await dispatchPrReviews({
      config: CONFIG, work: WORK,
      store: { listWorks: () => [workRecord({ issue: 231, prNumber: 232, state: "in-review" })] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-r", state: "queued", createdAt: Date.now() } as never; } },
      gh: async () => JSON.stringify([pr(230, { isDraft: true }), pr(232)]),
      log: () => {},
    });
    expect(count).toBe(0);
    expect(enqueued).toHaveLength(0);
  });

  test("a pull request the poll no longer lists frees the review claims it held (rfcclub/anima#823)", async () => {
    const finished: Array<{ repo: string; number: number }> = [];
    await dispatchPrReviews({
      config: CONFIG, work: WORK,
      store: {
        listWorks: () => [],
        reviewClaimNumbers: () => [230, 231],
        finishReviewClaims: (input) => { finished.push(input); },
      },
      mesh: { enqueue: async () => ({ id: "job-r", state: "queued", createdAt: Date.now() }) as never },
      gh: async () => JSON.stringify([pr(230)]),
      log: () => {},
    });
    // 230 is still open; 231 closed or merged since it was claimed.
    expect(finished).toEqual([{ repo: "rfcclub/anima", number: 231 }]);
  });

  test("a list at the poll limit proves nothing is closed, so no claim is freed", async () => {
    const finished: Array<{ repo: string; number: number }> = [];
    await dispatchPrReviews({
      config: CONFIG, work: WORK,
      store: {
        listWorks: () => [],
        reviewClaimNumbers: () => [1],
        finishReviewClaims: (input) => { finished.push(input); },
      },
      mesh: { enqueue: async () => ({ id: "job-r", state: "queued", createdAt: Date.now() }) as never },
      gh: async () => JSON.stringify(Array.from({ length: 100 }, (_, i) => pr(i + 10))),
      log: () => {},
    });
    expect(finished).toEqual([]);
  });

  /**
   * rfcclub/anima#823 review: assignee mode's list is filtered by `--assignee`, so a claimed pull request missing from
   * it has not necessarily closed. Closing a claim there needs a per-claim state read instead; an open one keeps its
   * slot, and a closed one frees it — otherwise a `done` row outside the work loop would lock its reviewer forever.
   */
  const assigneeDispatch = (stateOf: (number: number) => "open" | "closed") => async (args: string[]): Promise<string> => {
    if (args[0] !== "api") return JSON.stringify([pr(230)]);
    // Only the claimed pull requests the filtered list does not prove open are read.
    const number = Number(args[1]!.split("/").pop());
    return JSON.stringify({ number, state: stateOf(number), draft: false, created_at: "2026-11-01T20:30:00Z" });
  };
  const assigneeConfig: PipelineConfig = {
    ...CONFIG, dispatchMode: "assignee", laneAssignee: "lane-bot", allowedAssigners: ["owner-user"],
  };

  test("assignee mode keeps the claim of an open pull request its filtered list does not show (rfcclub/anima#823)", async () => {
    const finished: Array<{ repo: string; number: number }> = [];
    await dispatchPrReviews({
      config: assigneeConfig, work: WORK,
      store: {
        listWorks: () => [],
        reviewClaimNumbers: () => [230, 231],
        finishReviewClaims: (input) => { finished.push(input); },
      },
      mesh: { enqueue: async () => ({ id: "job-r", state: "queued", createdAt: Date.now() }) as never },
      // The poll returns only what is assigned to the lane: 231 is open but unassigned, not closed.
      gh: assigneeDispatch(() => "open"),
      log: () => {},
    });
    expect(finished).toEqual([]);
  });

  test("assignee mode frees the claim of a closed pull request, which nothing else would release (rfcclub/anima#823)", async () => {
    const finished: Array<{ repo: string; number: number }> = [];
    const read: number[] = [];
    await dispatchPrReviews({
      config: assigneeConfig, work: WORK,
      store: {
        listWorks: () => [],
        reviewClaimNumbers: () => [230, 231, 232],
        finishReviewClaims: (input) => { finished.push(input); },
      },
      mesh: { enqueue: async () => ({ id: "job-r", state: "queued", createdAt: Date.now() }) as never },
      gh: async (args: string[]) => {
        if (args[0] !== "api") return JSON.stringify([pr(230)]);
        // The per-claim state read is the pull itself; the review list of the dispatched pull request answers empty.
        const pull = /\/pulls\/(\d+)$/.exec(args[1]!);
        if (!pull) return "";
        const number = Number(pull[1]);
        read.push(number);
        return JSON.stringify({ number, state: number === 232 ? "closed" : "open" });
      },
      log: () => {},
    });
    // 230 is proven open by the list; the other two are read, and only the closed one frees its reviewer.
    expect(read).toEqual([231, 232]);
    expect(finished).toEqual([{ repo: "rfcclub/anima", number: 232 }]);
  });

  test("assignee mode frees nothing when a claimed pull request cannot be read (rfcclub/anima#823)", async () => {
    const finished: Array<{ repo: string; number: number }> = [];
    const lines: string[] = [];
    await dispatchPrReviews({
      config: assigneeConfig, work: WORK,
      store: {
        listWorks: () => [],
        reviewClaimNumbers: () => [231],
        finishReviewClaims: (input) => { finished.push(input); },
      },
      mesh: { enqueue: async () => ({ id: "job-r", state: "queued", createdAt: Date.now() }) as never },
      gh: async (args: string[]) => {
        if (args[0] !== "api") return JSON.stringify([pr(230)]);
        throw new Error("gh api failed");
      },
      log: (level, message) => lines.push(`${level} ${message}`),
    });
    // Fail closed: an unreadable state is not evidence of closure, so the slot is kept and the failure is logged.
    expect(finished).toEqual([]);
    expect(lines.some((line) => line.includes("could not read a claimed pull request"))).toBe(true);
  });

  test("assignee mode reads a bounded number of claimed pull requests per poll (rfcclub/anima#823)", async () => {
    const read: number[] = [];
    const claims = Array.from({ length: 25 }, (_, i) => 300 + i);
    await dispatchPrReviews({
      config: assigneeConfig, work: WORK,
      store: { listWorks: () => [], reviewClaimNumbers: () => claims, finishReviewClaims: () => {} },
      mesh: { enqueue: async () => ({ id: "job-r", state: "queued", createdAt: Date.now() }) as never },
      gh: async (args: string[]) => {
        if (args[0] !== "api") return JSON.stringify([pr(230)]);
        const pull = /\/pulls\/(\d+)$/.exec(args[1]!);
        if (!pull) return "";
        read.push(Number(pull[1]));
        return JSON.stringify({ number: 0, state: "open" });
      },
      log: () => {},
    });
    // One poll never becomes a scan of every claim; the rest are read on later polls, in the store's stable order.
    expect(read).toEqual(claims.slice(0, 10));
  });

  /**
   * rfcclub/anima#1029: the bound is fine, a fixed window is not. A claim that stays open frees nothing, so the
   * store's list is unchanged on the next poll; without a cursor the same first ten numbers are read every time and
   * a closed claim past them never frees its reviewer. Each poll must start after the last number it read.
   */
  test("assignee mode advances the bounded read past the claims the previous poll read (rfcclub/anima#1029)", async () => {
    const claims = Array.from({ length: 25 }, (_, i) => 300 + i);
    let cursor: number | null = null;
    const polls: number[][] = [];
    for (let i = 0; i < 3; i += 1) {
      const read: number[] = [];
      await dispatchPrReviews({
        config: assigneeConfig, work: WORK,
        store: {
          listWorks: () => [], reviewClaimNumbers: () => claims, finishReviewClaims: () => {},
          reviewClaimReadCursor: () => cursor,
          recordReviewClaimRead: (input) => { cursor = input.number; },
        },
        mesh: { enqueue: async () => ({ id: "job-r", state: "queued", createdAt: Date.now() }) as never },
        gh: async (args: string[]) => {
          if (args[0] !== "api") return JSON.stringify([pr(230)]);
          const pull = /\/pulls\/(\d+)$/.exec(args[1]!);
          if (!pull) return "";
          read.push(Number(pull[1]));
          return JSON.stringify({ number: 0, state: "open" });
        },
        log: () => {},
      });
      polls.push(read);
    }
    // Three polls against one store read three different windows of the same ten claims.
    expect(polls[0]).toEqual(claims.slice(0, 10));
    expect(polls[1]).toEqual(claims.slice(10, 20));
    expect(polls[2]).toEqual(claims.slice(20, 25).concat(claims.slice(0, 5)));
    expect(new Set(polls.flat()).size).toBe(25);
  });

  test("assignee mode wraps the read at the highest claim, so every claim keeps being read (rfcclub/anima#1029)", async () => {
    const claims = Array.from({ length: 12 }, (_, i) => 300 + i);
    let cursor: number | null = null;
    const polls: number[][] = [];
    for (let i = 0; i < 3; i += 1) {
      const read: number[] = [];
      await dispatchPrReviews({
        config: assigneeConfig, work: WORK,
        store: {
          listWorks: () => [], reviewClaimNumbers: () => claims, finishReviewClaims: () => {},
          reviewClaimReadCursor: () => cursor,
          recordReviewClaimRead: (input) => { cursor = input.number; },
        },
        mesh: { enqueue: async () => ({ id: "job-r", state: "queued", createdAt: Date.now() }) as never },
        gh: async (args: string[]) => {
          if (args[0] !== "api") return JSON.stringify([pr(230)]);
          const pull = /\/pulls\/(\d+)$/.exec(args[1]!);
          if (!pull) return "";
          read.push(Number(pull[1]));
          return JSON.stringify({ number: 0, state: "open" });
        },
        log: () => {},
      });
      polls.push(read);
    }
    // The second poll reaches the rest and wraps to the lowest claims, so the bound still holds and no poll stalls
    // on the same first ten: the last two claims are read, then the window fills from the bottom of the list.
    expect(polls[0]).toEqual(claims.slice(0, 10));
    expect(polls[1]).toEqual([...claims.slice(10, 12), ...claims.slice(0, 8)]);
    expect(polls[2]).toEqual([...claims.slice(8, 12), ...claims.slice(0, 6)]);
  });

  test("assignee mode frees a closed claim past the bound on a later poll (rfcclub/anima#1029)", async () => {
    const claims = Array.from({ length: 25 }, (_, i) => 300 + i);
    const closed = 324;
    const finished: Array<{ repo: string; number: number }> = [];
    let live = [...claims];
    let cursor: number | null = null;
    for (let i = 0; i < 3; i += 1) {
      await dispatchPrReviews({
        config: assigneeConfig, work: WORK,
        store: {
          listWorks: () => [], reviewClaimNumbers: () => live,
          finishReviewClaims: (input) => {
            finished.push(input);
            live = live.filter((number) => number !== input.number);
          },
          reviewClaimReadCursor: () => cursor,
          recordReviewClaimRead: (input) => { cursor = input.number; },
        },
        mesh: { enqueue: async () => ({ id: "job-r", state: "queued", createdAt: Date.now() }) as never },
        gh: async (args: string[]) => {
          if (args[0] !== "api") return JSON.stringify([pr(230)]);
          const pull = /\/pulls\/(\d+)$/.exec(args[1]!);
          if (!pull) return "";
          const number = Number(pull[1]);
          return JSON.stringify({ number, state: number === closed ? "closed" : "open" });
        },
        log: () => {},
      });
    }
    // 324 sits past the first ten claims, which stay open and so are read again on any fixed window.
    expect(finished).toEqual([{ repo: "rfcclub/anima", number: closed }]);
  });

  /**
   * rfcclub/anima#1029 review: an unreadable claim frees nothing, but advancing past it for good would abandon it —
   * a closed claim that keeps failing to read would never free its reviewer. It is retried first on the next poll
   * while the rest of the window keeps moving forward, so a transient failure costs one poll, not a whole cycle.
   */
  test("assignee mode retries a claim whose state read failed on the next poll (rfcclub/anima#1029 review)", async () => {
    const claims = Array.from({ length: 25 }, (_, i) => 300 + i);
    let cursor: number | null = null;
    let failures: number[] = [];
    let unreadable: number | null = 300;
    const polls: number[][] = [];
    for (let i = 0; i < 3; i += 1) {
      const read: number[] = [];
      await dispatchPrReviews({
        config: assigneeConfig, work: WORK,
        store: {
          listWorks: () => [], reviewClaimNumbers: () => claims, finishReviewClaims: () => {},
          reviewClaimReadCursor: () => cursor,
          recordReviewClaimRead: (input) => { cursor = input.number; },
          reviewClaimReadFailures: () => failures,
          recordReviewClaimReadFailures: (input) => { failures = input.numbers; },
        },
        mesh: { enqueue: async () => ({ id: "job-r", state: "queued", createdAt: Date.now() }) as never },
        gh: async (args: string[]) => {
          if (args[0] !== "api") return JSON.stringify([pr(230)]);
          const pull = /\/pulls\/(\d+)$/.exec(args[1]!);
          if (!pull) return "";
          const number = Number(pull[1]);
          read.push(number);
          if (number === unreadable) throw new Error("gh api failed");
          return JSON.stringify({ number, state: "open" });
        },
        log: () => {},
      });
      polls.push(read);
      // The failure was transient: it clears for the third poll, which must still move forward.
      if (i === 1) unreadable = null;
    }
    // The failed claim is read again first, and the forward window still covers the next numbers.
    expect(polls[0]).toEqual(claims.slice(0, 10));
    expect(polls[1]).toEqual([300, ...claims.slice(10, 19)]);
    // The second poll's forward window ended at 318, so this one wraps: 300 is retried first, then the last claims
    // are read and the window continues from the bottom of the list.
    expect(polls[2]).toEqual([300, ...claims.slice(19, 25), ...claims.slice(1, 4)]);
    // Only the retried claim is remembered as failed; the poll that read it successfully forgets it.
    expect(failures).toEqual([]);
  });

  /**
   * rfcclub/anima#1029 review: a claim whose state read keeps failing must stay in the retry set and be read again,
   * not be abandoned after one failure. A closed claim that keeps throwing would otherwise never free its reviewer.
   */
  test("assignee mode keeps retrying a claim that keeps failing until it reads (rfcclub/anima#1029 review)", async () => {
    const claims = Array.from({ length: 25 }, (_, i) => 300 + i);
    const closed = 324;
    let cursor: number | null = null;
    let failures: number[] = [];
    let live = [...claims];
    const finished: Array<{ repo: string; number: number }> = [];
    const read: number[] = [];
    // 324 fails to read twice in a row; only then does its state come back, and it is closed.
    let failLeft = 2;
    for (let i = 0; i < 5; i += 1) {
      await dispatchPrReviews({
        config: assigneeConfig, work: WORK,
        store: {
          listWorks: () => [], reviewClaimNumbers: () => live,
          finishReviewClaims: (input) => {
            finished.push(input);
            live = live.filter((number) => number !== input.number);
          },
          reviewClaimReadCursor: () => cursor,
          recordReviewClaimRead: (input) => { cursor = input.number; },
          reviewClaimReadFailures: () => failures,
          recordReviewClaimReadFailures: (input) => { failures = input.numbers; },
        },
        mesh: { enqueue: async () => ({ id: "job-r", state: "queued", createdAt: Date.now() }) as never },
        gh: async (args: string[]) => {
          if (args[0] !== "api") return JSON.stringify([pr(230)]);
          const pull = /\/pulls\/(\d+)$/.exec(args[1]!);
          if (!pull) return "";
          const number = Number(pull[1]);
          read.push(number);
          if (number === closed && failLeft > 0) {
            failLeft -= 1;
            throw new Error("gh api failed");
          }
          return JSON.stringify({ number, state: number === closed ? "closed" : "open" });
        },
        log: () => {},
      });
    }
    // Two failures cost two polls; the third read succeeds, so the reviewer is freed rather than left waiting: the
    // claim was remembered and retried on the next polls, never skipped for good.
    expect(read.filter((number) => number === closed)).toHaveLength(3);
    expect(finished).toEqual([{ repo: "rfcclub/anima", number: closed }]);
    // Once the read succeeds, nothing is remembered as failed any more.
    expect(failures).toEqual([]);
  });

  /**
   * rfcclub/anima#1029 review: the retry set is an accelerator, not the only way a claim is ever read again. More
   * claims can fail at once than one poll retries, so only a bounded set is remembered — otherwise the same few
   * permanent failures would fill every retry slot forever and the fast retry would stop helping anybody. The rest
   * are not abandoned: the forward window reads every claim on some poll.
   */
  test("assignee mode remembers only a bounded retry set, since the forward window still reads the rest", async () => {
    const claims = Array.from({ length: 25 }, (_, i) => 300 + i);
    // More failures than ASSIGNEE_CLAIM_RETRIES (5), all permanent.
    const unreadable = new Set([300, 301, 302, 303, 304, 305, 306]);
    let cursor: number | null = null;
    let failures: number[] = [];
    let recorded: number[] = [];
    await dispatchPrReviews({
      config: assigneeConfig, work: WORK,
      store: {
        listWorks: () => [], reviewClaimNumbers: () => claims, finishReviewClaims: () => {},
        reviewClaimReadCursor: () => cursor,
        recordReviewClaimRead: (input) => { cursor = input.number; },
        reviewClaimReadFailures: () => failures,
        recordReviewClaimReadFailures: (input) => { recorded = input.numbers; failures = input.numbers; },
      },
      mesh: { enqueue: async () => ({ id: "job-r", state: "queued", createdAt: Date.now() }) as never },
      gh: async (args: string[]) => {
        if (args[0] !== "api") return JSON.stringify([pr(230)]);
        const pull = /\/pulls\/(\d+)$/.exec(args[1]!);
        if (!pull) return "";
        const number = Number(pull[1]);
        if (unreadable.has(number)) throw new Error("gh api failed");
        return JSON.stringify({ number, state: "open" });
      },
      log: () => {},
    });
    // Seven claims failed, but only the first five are remembered for a fast retry; the rest rely on the forward
    // window, which the poll advanced (cursor past 309), so none of them stops being read.
    expect(recorded).toEqual([300, 301, 302, 303, 304]);
    expect(cursor).toBe(309);
  });

  test("a store that cannot record the cursor still frees claims instead of failing the poll (rfcclub/anima#1029)", async () => {
    const finished: Array<{ repo: string; number: number }> = [];
    const lines: string[] = [];
    await dispatchPrReviews({
      config: assigneeConfig, work: WORK,
      store: {
        listWorks: () => [], reviewClaimNumbers: () => [231, 232],
        finishReviewClaims: (input) => { finished.push(input); },
        reviewClaimReadCursor: () => null,
        recordReviewClaimRead: () => { throw new Error("database is locked"); },
      },
      mesh: { enqueue: async () => ({ id: "job-r", state: "queued", createdAt: Date.now() }) as never },
      gh: assigneeDispatch((number) => (number === 232 ? "closed" : "open")),
      log: (level, message) => lines.push(`${level} ${message}`),
    });
    // The read and the release happened; only the bookkeeping of where to start next time was lost.
    expect(finished).toEqual([{ repo: "rfcclub/anima", number: 232 }]);
    expect(lines.some((line) => line.includes("could not record the claim read cursor"))).toBe(true);
  });

  test("a closed claim past the bound frees its reviewer through the real store (rfcclub/anima#1029)", async () => {
    // The issue's own reproduction: one store, 25 claims (300..324), every pull request open except 324, and an
    // assignee-mode list that proves none of them open. Before the cursor every poll read 300..309, so 324 was never
    // probed and its reviewer stayed at the cap forever.
    const store = WorkStore.open(":memory:", { rootBase: dir });
    try {
      const claims = Array.from({ length: 25 }, (_, i) => 300 + i);
      for (const number of claims) {
        store.reserveReviewClaim({
          claimId: `claim-${number}`, reviewerMeshId: "cleo-anima-cab0dbd4@host-1",
          repo: "rfcclub/anima", number, head: "a".repeat(40), admit: () => true,
        });
      }
      const polls: number[][] = [];
      for (let i = 0; i < 3; i += 1) {
        const read: number[] = [];
        await dispatchPrReviews({
          config: assigneeConfig, work: WORK, store,
          mesh: { enqueue: async () => ({ id: "job-r", state: "queued", createdAt: Date.now() }) as never },
          gh: async (args: string[]) => {
            if (args[0] !== "api") return JSON.stringify([pr(230)]);
            const pull = /\/pulls\/(\d+)$/.exec(args[1]!);
            if (!pull) return "";
            const number = Number(pull[1]);
            read.push(number);
            return JSON.stringify({ number, state: number === 324 ? "closed" : "open" });
          },
          log: () => {},
        });
        polls.push(read);
      }
      expect(polls[0]).toEqual(claims.slice(0, 10));
      expect(polls[1]).toEqual(claims.slice(10, 20));
      // The third poll reaches the claim past the old fixed window and frees exactly it.
      expect(polls[2]).toContain(324);
      expect(store.openReviewCountForReviewer("cleo-anima-cab0dbd4@host-1")).toBe(24);
      // Forward progress is recorded, so the next poll starts after 304 again rather than at 300.
      expect(store.reviewClaimReadCursor("rfcclub/anima")).toBe(304);
    } finally {
      store.close();
    }
  });

  test("honors the cutoff and the per-poll cap", async () => {
    const enqueued: unknown[] = [];
    const count = await dispatchPrReviews({
      config: { ...CONFIG, maxReviewPerPoll: 2, notBefore: Date.parse("2026-11-01T20:00:00Z") }, work: WORK,
      store: { listWorks: () => [] },
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-r", state: "queued", createdAt: Date.now() } as never; } },
      gh: async () => JSON.stringify([
        pr(1, { createdAt: "2026-11-01T10:00:00Z" }),
        pr(2), pr(3), pr(4),
      ]),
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
  // The dispatcher re-reads an issue's labels right before the first enqueue (an owner may have assigned it since
  // the poll); the api read answers "no labels" unless a test wants otherwise.
  const ghIssues = (list: unknown, api = "[]") => async (args: string[]) => {
    if (args[0] === "api" && /\/issues\/\d+\/comments/.test(args[1] ?? "")) {
      return (list as Array<{ number: number; title?: string; body?: string }>).map(ownerGrant).join("\n");
    }
    return args[0] === "api" ? api : JSON.stringify(list);
  };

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
      gh: ghIssues([issue(7, "plain"), issue(8, "fast", ["orca:intent", "orca:approved", HIGH])]),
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
      gh: async (args) => {
        if (args[0] === "api" && /\/issues\/\d+\/comments/.test(args[1] ?? "")) {
          return ownerGrant(issue(9, "fast"));
        }
        if (args[0] === "api") return JSON.stringify(
          args[1]!.endsWith("/9") ? ["orca:intent", "orca:approved", HIGH] : ["orca:intent", "orca:approved"]);
        return JSON.stringify(args.includes("rfcclub/other")
          ? [issue(9, "fast", ["orca:intent", "orca:approved", HIGH])]
          : [issue(7, "plain")]);
      },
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

  test("a labelled blocked work is still deferred while continued works hold the backlog slots", async () => {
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
        listEvents: (workId: string) => workId.startsWith("wrunning")
          ? [{ seq: 1, workId, at: "2026-11-01T00:00:00Z", kind: "limit-continuation", data: {} }] : [],
      },
      mesh: sink(enqueued),
      gh: async () => JSON.stringify([issue(7, body, ["orca:intent", "orca:approved", HIGH])]),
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
      gh: ghIssues([issue(7, "plain")]), log: () => {}, now: () => 1_000,
    });
    expect(enqueued[0]!.priority).toBe(-10);
  });

  test("an unapproved intent with the label is reviewed first, with the high priority", async () => {
    const enqueued: Array<Record<string, any>> = [];
    const count = await dispatchIntentReviews({
      config: { ...CONFIG, maxIntentPerPoll: 1 }, work: WORK, store: { listWorks: () => [] }, mesh: sink(enqueued),
      gh: async () => JSON.stringify([issue(7, "plain", ["orca:intent"]), issue(8, "fast", ["orca:intent", HIGH])]),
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
      gh: async () => JSON.stringify([{ number: 1, headRefOid: HEAD, isDraft: false, createdAt: "2026-11-01T20:30:00Z", author: { login: "rfcclub" }, labels: [] }]),
      log: () => {},
    });
    expect(enqueued[0]!.priority ?? 0).toBe(0);
  });
});

describe("issue claim lifecycle in pipeline (#833)", () => {
  test("loadPipelineConfig validates staleClaimMs as an integer >= 60000", () => {
    write({ repos: ["rfcclub/anima"], notBefore: "2026-11-01T20:00:00Z", staleClaimMs: 3_600_000 });
    expect(loadPipelineConfig(path)!.staleClaimMs).toBe(3_600_000);
    write({ repos: ["rfcclub/anima"], notBefore: "2026-11-01T20:00:00Z", staleClaimMs: 59_999 });
    expect(errorOf(() => loadPipelineConfig(path))).toContain("staleClaimMs");
    write({ repos: ["rfcclub/anima"], notBefore: "2026-11-01T20:00:00Z", staleClaimMs: 60_000.5 });
    expect(errorOf(() => loadPipelineConfig(path))).toContain("staleClaimMs");
  });

  test("skips an approved issue claimed by another agent and logs the reason", async () => {
    const enqueued: Array<Record<string, any>> = [];
    const logs = logLines();
    const count = await dispatchApprovedIssues({
      config: CONFIG,
      work: WORK,
      store: { listWorks: () => [] },
      mesh: { enqueue: async (job) => { enqueued.push(job); return { id: "j1", state: "queued", createdAt: 1_000 }; } },
      gh: ghList([issue(7, "body", ["orca:approved", "claimed:cleo"])]),
      log: (level, message, fields) => logs.push({ level, message, fields }),
      now: () => 1_000,
    });
    expect(count).toBe(0);
    expect(enqueued).toHaveLength(0);
    expect(logs.some((entry) => entry.message === "issue dispatch skipped: claimed by another agent")).toBe(true);
  });

  test("pre-enqueue fresh label check skips when a foreign claimed:* label appeared after snapshot", async () => {
    const enqueued: Array<Record<string, any>> = [];
    const logs = logLines();
    const count = await dispatchApprovedIssues({
      config: CONFIG,
      work: WORK,
      store: { listWorks: () => [] },
      mesh: { enqueue: async (job) => { enqueued.push(job); return { id: "j1", state: "queued", createdAt: 1_000 }; } },
      gh: ghList([issue(7, "body", ["orca:approved"])], () => ["orca:approved", "claimed:cleo"]),
      log: (level, message, fields) => logs.push({ level, message, fields }),
      now: () => 1_000,
    });
    expect(count).toBe(0);
    expect(enqueued).toHaveLength(0);
    expect(logs.some((entry) => entry.message === "issue dispatch skipped: claimed by another agent")).toBe(true);
  });

  test("own claimed:<author> does not block own queued recovery or issueStillNeedsWork", async () => {
    const body = "approved body";
    const digest = issueDigest(body);
    const store = WorkStore.open(":memory:", { rootBase: dir });
    try {
      const created = store.createWork({
        repo: "rfcclub/anima", issue: 7, approvedDigest: digest, config: loadWorkConfig({ author: "finn" }),
      }).work;
      const enqueued: Array<Record<string, any>> = [];
      let call = 0;
      const count = await dispatchApprovedIssues({
        config: CONFIG,
        work: WORK,
        store,
        mesh: {
          enqueue: async (job) => {
            enqueued.push(job);
            call += 1;
            return { id: `j-${call}`, state: call === 1 ? "expired" : "queued", createdAt: 1_000 };
          },
          getJob: async (id) => ({ id, state: "expired", claims: [] } as any),
        },
        gh: ghList([issue(7, body, ["orca:approved", "claimed:finn"])]),
        log: () => {},
        now: () => 1_000,
      });
      expect(count).toBe(1);
      expect(enqueued[1]!.workRef).toBe(`${created.workId}.${digest}`);

      // issueStillNeedsWork allows own claimed:finn and rejects foreign claimed:cleo.
      const graphql = (labels: string[]) => async () => JSON.stringify({
        data: {
          repository: {
            issue: {
              state: "OPEN",
              body,
              labels: { nodes: labels.map((name) => ({ name })), pageInfo: { hasNextPage: false } },
              closedByPullRequestsReferences: { nodes: [], pageInfo: { hasNextPage: false } },
            },
          },
        },
      });
      expect(await issueStillNeedsWork(graphql(["orca:approved", "claimed:finn"]), "rfcclub/anima", 7, digest, "orca:approved", undefined, "claimed:finn")).toBe(true);
      expect(await issueStillNeedsWork(graphql(["orca:approved", "claimed:cleo"]), "rfcclub/anima", 7, digest, "orca:approved", undefined, "claimed:finn")).toBe(false);
    } finally {
      store.close();
    }
  });

  test("releases stale idle foreign claim and dispatches, or fails closed when still active/unreadable", async () => {
    const enqueued: Array<Record<string, any>> = [];
    const staleChecks: Array<{ claimedLabel: string; staleClaimMs: number }> = [];
    let liveLabels = ["orca:approved", "claimed:cleo"];
    const issueClaims: IssueClaimPort = {
      async claimIssue(input) { return { claimed: true, label: `claimed:${input.author}` }; },
      async releaseIssueClaim() {},
      async releaseStaleClaimIfIdle(input) {
        staleChecks.push({ claimedLabel: input.claimedLabel, staleClaimMs: input.staleClaimMs });
        liveLabels = ["orca:approved"];
        return { released: true, reason: "released stale claim after 1h" };
      },
    };

    const count = await dispatchApprovedIssues({
      config: { ...CONFIG, staleClaimMs: 3_600_000 },
      work: WORK,
      store: { listWorks: () => [] },
      mesh: { enqueue: async (job) => { enqueued.push(job); return { id: "j1", state: "queued", createdAt: 1_000 }; } },
      gh: ghList([issue(7, "body", ["orca:approved", "claimed:cleo"])], () => liveLabels),
      issueClaims,
      log: () => {},
      now: () => 1_000,
    });
    expect(staleChecks).toEqual([{ claimedLabel: "claimed:cleo", staleClaimMs: 3_600_000 }]);
    expect(count).toBe(1);
    expect(enqueued).toHaveLength(1);

    // Fail closed when stale claim check throws.
    const enqueued2: Array<Record<string, any>> = [];
    const logs = logLines();
    const count2 = await dispatchApprovedIssues({
      config: CONFIG,
      work: WORK,
      store: { listWorks: () => [] },
      mesh: { enqueue: async (job) => { enqueued2.push(job); return { id: "j2", state: "queued", createdAt: 1_000 }; } },
      gh: ghList([issue(7, "body", ["orca:approved", "claimed:cleo"])]),
      issueClaims: {
        ...issueClaims,
        async releaseStaleClaimIfIdle() { throw new Error("gh failed"); },
      },
      log: (level, message, fields) => logs.push({ level, message, fields }),
      now: () => 1_000,
    });
    expect(count2).toBe(0);
    expect(enqueued2).toHaveLength(0);
    expect(logs.some((entry) => entry.message === "issue dispatch skipped: claimed by another agent")).toBe(true);
  });

  test("releases own claim when superseding or expiring an unstarted work", async () => {
    const store = WorkStore.open(":memory:", { rootBase: dir });
    try {
      const released: Array<{ repo: string; issue: number; author: string }> = [];
      const issueClaims: IssueClaimPort = {
        async claimIssue(input) { return { claimed: true, label: `claimed:${input.author}` }; },
        async releaseIssueClaim(input) { released.push({ repo: input.repo, issue: input.issue, author: input.author }); },
        async releaseStaleClaimIfIdle() { return { released: false, reason: "not stale" }; },
      };

      // 1) Superseded unstarted work (issue body edited) releases old work's claim.
      const oldWork = store.createWork({
        repo: "rfcclub/anima", issue: 7, approvedDigest: issueDigest("old body"), config: loadWorkConfig({ author: "finn" }),
      }).work;
      await dispatchApprovedIssues({
        config: CONFIG,
        work: WORK,
        store,
        mesh: { enqueue: async () => ({ id: "j-new", state: "queued", createdAt: 1_000 }) },
        gh: ghList([issue(7, "new body", ["orca:approved"])]),
        issueClaims,
        log: () => {},
        now: () => 1_000,
      });
      expect(store.getWork(oldWork.workId)!.state).toBe("blocked");
      expect(released).toEqual([{ repo: "rfcclub/anima", issue: 7, author: "finn" }]);

      // 2) Expired unstarted work past maxStartRedispatch releases own claim.
      const expiredBody = "expired body";
      const expiredWork = store.createWork({
        repo: "rfcclub/anima", issue: 8, approvedDigest: issueDigest(expiredBody), config: loadWorkConfig({ author: "finn" }),
      }).work;
      await dispatchApprovedIssues({
        config: { ...CONFIG, maxStartRedispatch: 0 },
        work: WORK,
        store,
        mesh: {
          enqueue: async () => ({ id: "j-exp", state: "expired", createdAt: 1_000 }),
          getJob: async () => ({ id: "j-exp", state: "expired", claims: [] } as any),
        },
        gh: ghList([issue(8, expiredBody, ["orca:approved", "claimed:finn"])]),
        issueClaims,
        log: () => {},
        now: () => 1_000,
      });
      expect(store.getWork(expiredWork.workId)!.state).toBe("blocked");
      expect(released).toEqual([
        { repo: "rfcclub/anima", issue: 7, author: "finn" },
        { repo: "rfcclub/anima", issue: 8, author: "finn" },
      ]);
    } finally {
      store.close();
    }
  });
});

describe("assignee dispatch mode (#686)", () => {
  const ASSIGNEE_CONFIG: PipelineConfig = {
    ...CONFIG,
    dispatchMode: "assignee",
    laneAssignee: "lane-bot",
    allowedAssigners: ["owner-user", "orchestrator[bot]"],
  };

  function assigneeGraphQl(
    kind: "issue" | "pullRequest",
    options: {
      assignees?: string[];
      assigneesHasNextPage?: boolean;
      events?: Array<{
        __typename?: string;
        createdAt?: string;
        actor?: { __typename?: string; login?: string } | null;
        assignee?: { __typename?: string; login?: string } | null;
      }>;
      errors?: unknown;
    } = {},
  ): string {
    const assignees = options.assignees ?? ["lane-bot"];
    const events = options.events ?? [
      {
        __typename: "AssignedEvent",
        createdAt: "2026-11-02T00:00:00Z",
        actor: { __typename: "User", login: "owner-user" },
        assignee: { __typename: "User", login: "lane-bot" },
      },
    ];
    return JSON.stringify({
      ...(options.errors ? { errors: options.errors } : {}),
      data: {
        repository: {
          [kind]: {
            assignees: {
              nodes: assignees.map((login) => ({ login })),
              pageInfo: { hasNextPage: options.assigneesHasNextPage ?? false },
            },
            timelineItems: { nodes: events },
          },
        },
      },
    });
  }

  test("loadPipelineConfig validates dispatchMode, laneAssignee, and allowedAssigners", () => {
    write({
      repos: ["rfcclub/anima"],
      notBefore: "2026-11-01T20:00:00Z",
      dispatchMode: "assignee",
      laneAssignee: "lane-bot",
      allowedAssigners: ["owner-user", "orchestrator[bot]"],
    });
    const loaded = loadPipelineConfig(path)!;
    expect(loaded.dispatchMode).toBe("assignee");
    expect(loaded.laneAssignee).toBe("lane-bot");
    expect(loaded.allowedAssigners).toEqual(["owner-user", "orchestrator[bot]"]);

    // Label mode omits optional assignee fields when absent.
    write({ repos: ["rfcclub/anima"], notBefore: "2026-11-01T20:00:00Z" });
    const defaultCfg = loadPipelineConfig(path)!;
    expect("dispatchMode" in defaultCfg).toBe(false);
    expect("laneAssignee" in defaultCfg).toBe(false);
    expect("allowedAssigners" in defaultCfg).toBe(false);

    // Invalid configurations fail closed.
    write({ repos: ["rfcclub/anima"], notBefore: "2026-11-01T20:00:00Z", dispatchMode: "webhook" });
    expect(errorOf(() => loadPipelineConfig(path))).toContain("dispatchMode");

    write({ repos: ["rfcclub/anima"], notBefore: "2026-11-01T20:00:00Z", dispatchMode: "assignee", allowedAssigners: ["owner-user"] });
    expect(errorOf(() => loadPipelineConfig(path))).toContain("laneAssignee");

    write({ repos: ["rfcclub/anima"], notBefore: "2026-11-01T20:00:00Z", dispatchMode: "assignee", laneAssignee: "lane-bot" });
    expect(errorOf(() => loadPipelineConfig(path))).toContain("allowedAssigners");

    write({ repos: ["rfcclub/anima"], notBefore: "2026-11-01T20:00:00Z", dispatchMode: "assignee", laneAssignee: "lane-bot", allowedAssigners: [] });
    expect(errorOf(() => loadPipelineConfig(path))).toContain("allowedAssigners");

    write({ repos: ["rfcclub/anima"], notBefore: "2026-11-01T20:00:00Z", dispatchMode: "assignee", laneAssignee: "bad login!", allowedAssigners: ["owner-user"] });
    expect(errorOf(() => loadPipelineConfig(path))).toContain("laneAssignee");

    write({ repos: ["rfcclub/anima"], notBefore: "2026-11-01T20:00:00Z", dispatchMode: "assignee", laneAssignee: "lane-bot", allowedAssigners: ["owner-user", "OWNER-USER"] });
    expect(errorOf(() => loadPipelineConfig(path))).toContain("duplicate allowedAssigner");
  });

  test("dispatches approved enhancement assigned by allowed User or Bot actor and comments once on fresh enqueue", async () => {
    const calls: string[][] = [];
    const comments: string[] = [];
    const enqueued: Array<Record<string, any>> = [];
    const listed = [
      { ...issue(10, "enh by user", ["enhancement", "orca:approved"]), assignees: [{ login: "lane-bot" }] },
      { ...issue(11, "enh by bot", ["enhancement", "orca:approved"]), assignees: [{ login: "lane-bot" }] },
    ];
    const gh = async (args: string[]): Promise<string> => {
      calls.push(args);
      if (args[0] === "issue" && args[1] === "list") return JSON.stringify(listed);
      if (args[0] === "api" && args[1] === "graphql") {
        const isIssue11 = args.includes("number=11");
        return assigneeGraphQl("issue", {
          events: [
            {
              __typename: "AssignedEvent",
              createdAt: "2026-11-02T00:00:00Z",
              actor: isIssue11
                ? { __typename: "Bot", login: "orchestrator" }
                : { __typename: "User", login: "owner-user" },
              assignee: { __typename: "User", login: "lane-bot" },
            },
          ],
        });
      }
      if (args[0] === "api" && args[1] === "-X" && args[2] === "POST" && args[3]?.endsWith("/comments")) {
        comments.push(args[5] ?? "");
        return "{}";
      }
      if (args[0] === "api" && /^repos\/.+\/issues\/\d+$/.test(args[1] ?? "")) {
        return JSON.stringify(["enhancement", "orca:approved"]);
      }
      return "{}";
    };

    const count = await dispatchApprovedIssues({
      config: ASSIGNEE_CONFIG,
      work: WORK,
      store: { listWorks: () => [] },
      mesh: { enqueue: async (job) => { enqueued.push(job); return { id: `job-${enqueued.length}`, state: "queued", createdAt: 1_000 }; } },
      gh,
      log: () => {},
      now: () => 1_000,
    });

    expect(count).toBe(2);
    expect(enqueued).toHaveLength(2);
    expect(calls[0]).toContain("--assignee");
    expect(calls[0]).toContain("lane-bot");
    expect(comments).toEqual([
      "body=Dispatched start-work job `job-1` for assignee `lane-bot` (assigned by `owner-user`).",
      "body=Dispatched start-work job `job-2` for assignee `lane-bot` (assigned by `orchestrator[bot]`).",
    ]);

    // Replay (stale createdAt -> not fresh) must not post a duplicate comment.
    comments.length = 0;
    const replayCount = await dispatchApprovedIssues({
      config: ASSIGNEE_CONFIG,
      work: WORK,
      store: { listWorks: () => [] },
      mesh: { enqueue: async () => ({ id: "job-1", state: "queued", createdAt: 0 }) },
      gh,
      log: () => {},
      now: () => 100_000,
    });
    expect(replayCount).toBe(0);
    expect(comments).toHaveLength(0);
  });

  test("skips disallowed assigner and logs the actor; skips unapproved enhancement but dispatches bug without approval label", async () => {
    const enqueued: Array<Record<string, any>> = [];
    const logs = logLines();
    const listed = [
      { ...issue(20, "bad actor", ["enhancement", "orca:approved"]), assignees: [{ login: "lane-bot" }] },
      { ...issue(21, "unapproved enh", ["enhancement"]), assignees: [{ login: "lane-bot" }] },
      { ...issue(22, "bug without approval", ["bug"]), assignees: [{ login: "lane-bot" }] },
    ];
    const gh = async (args: string[]): Promise<string> => {
      if (args[0] === "issue" && args[1] === "list") return JSON.stringify(listed);
      if (args[0] === "api" && args[1] === "graphql") {
        const isIssue20 = args.includes("number=20");
        return assigneeGraphQl("issue", {
          events: [
            {
              __typename: "AssignedEvent",
              createdAt: "2026-11-02T00:00:00Z",
              actor: isIssue20
                ? { __typename: "Bot", login: "finn-gotako" }
                : { __typename: "User", login: "owner-user" },
              assignee: { __typename: "User", login: "lane-bot" },
            },
          ],
        });
      }
      if (args[0] === "api" && /^repos\/.+\/issues\/\d+$/.test(args[1] ?? "")) {
        const num = Number(args[1]!.split("/").pop());
        return JSON.stringify(num === 22 ? ["bug"] : ["enhancement", "orca:approved"]);
      }
      return "{}";
    };

    const count = await dispatchApprovedIssues({
      config: ASSIGNEE_CONFIG,
      work: WORK,
      store: { listWorks: () => [] },
      mesh: { enqueue: async (job) => { enqueued.push(job); return { id: "job-bug", state: "queued", createdAt: 1_000 }; } },
      gh,
      log: (level, message, fields) => logs.push({ level, message, fields }),
      now: () => 1_000,
    });

    expect(count).toBe(1);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.target.number).toBe(22);
    const skipLog = logs.find((entry) => entry.message === "issue dispatch skipped: invalid or disallowed assignee");
    expect(skipLog?.fields?.issue).toBe(20);
    expect(skipLog?.fields?.actor).toBe("finn-gotako[bot]");
  });

  test("unassigning before poll or before GraphQL re-check prevents dispatch, and unreadable GraphQL fails closed", async () => {
    const enqueued: Array<Record<string, any>> = [];
    const listed = [
      { ...issue(30, "unassigned in list", ["enhancement", "orca:approved"]), assignees: [{ login: "someone-else" }] },
      { ...issue(31, "unassigned before graphql", ["enhancement", "orca:approved"]), assignees: [{ login: "lane-bot" }] },
      { ...issue(32, "graphql error", ["enhancement", "orca:approved"]), assignees: [{ login: "lane-bot" }] },
    ];
    const gh = async (args: string[]): Promise<string> => {
      if (args[0] === "issue" && args[1] === "list") return JSON.stringify(listed);
      if (args[0] === "api" && args[1] === "graphql") {
        if (args.includes("number=31")) return assigneeGraphQl("issue", { assignees: [] });
        return assigneeGraphQl("issue", { errors: [{ message: "boom" }] });
      }
      if (args[0] === "api" && /^repos\/.+\/issues\/\d+$/.test(args[1] ?? "")) {
        return JSON.stringify(["enhancement", "orca:approved"]);
      }
      return "{}";
    };

    const count = await dispatchApprovedIssues({
      config: ASSIGNEE_CONFIG,
      work: WORK,
      store: { listWorks: () => [] },
      mesh: { enqueue: async (job) => { enqueued.push(job); return { id: "j", state: "queued", createdAt: 1_000 }; } },
      gh,
      log: () => {},
      now: () => 1_000,
    });

    expect(count).toBe(0);
    expect(enqueued).toHaveLength(0);

    // Direct verifyAssigneeDispatch check: latest assignment event overrides an older disallowed one.
    const latestAllowed = await verifyAssigneeDispatch(
      async () => assigneeGraphQl("issue", {
        events: [
          {
            __typename: "AssignedEvent",
            createdAt: "2026-11-01T00:00:00Z",
            actor: { __typename: "User", login: "stranger" },
            assignee: { __typename: "User", login: "lane-bot" },
          },
          {
            __typename: "AssignedEvent",
            createdAt: "2026-11-02T00:00:00Z",
            actor: { __typename: "Bot", login: "orchestrator" },
            assignee: { __typename: "User", login: "lane-bot" },
          },
        ],
      }),
      "rfcclub/anima", "issue", 33, "lane-bot", ["orchestrator[bot]"],
    );
    expect(latestAllowed).toEqual({ ok: true, actor: "orchestrator[bot]" });
  });

  test("dispatchPrReviews in assignee mode verifies assigner, excludes PR author, posts comment, and skips disallowed or unassigned PRs", async () => {
    const calls: string[][] = [];
    const comments: string[] = [];
    const enqueued: Array<Record<string, any>> = [];
    const logs = logLines();
    const head1 = "a".repeat(40);
    const head2 = "b".repeat(40);
    const head3 = "c".repeat(40);
    const prs = [
      {
        number: 50, headRefOid: head1, isDraft: false, createdAt: "2026-11-02T00:00:00Z",
        author: { login: "cleo-gotako[bot]" }, labels: [], assignees: [{ login: "lane-bot" }],
      },
      {
        number: 51, headRefOid: head2, isDraft: false, createdAt: "2026-11-02T00:00:00Z",
        author: { login: "other-dev" }, labels: [], assignees: [{ login: "lane-bot" }],
      },
      {
        number: 52, headRefOid: head3, isDraft: false, createdAt: "2026-11-02T00:00:00Z",
        author: { login: "other-dev" }, labels: [], assignees: [{ login: "lane-bot" }],
      },
    ];

    const gh = async (args: string[]): Promise<string> => {
      calls.push(args);
      if (args[0] === "pr" && args[1] === "list") return JSON.stringify(prs);
      if (args[0] === "api" && args[1] === "graphql") {
        if (args.includes("number=50")) {
          return assigneeGraphQl("pullRequest", {
            events: [{
              __typename: "AssignedEvent",
              createdAt: "2026-11-02T00:00:00Z",
              actor: { __typename: "Bot", login: "orchestrator" },
              assignee: { __typename: "User", login: "lane-bot" },
            }],
          });
        }
        if (args.includes("number=51")) {
          return assigneeGraphQl("pullRequest", {
            events: [{
              __typename: "AssignedEvent",
              createdAt: "2026-11-02T00:00:00Z",
              actor: { __typename: "User", login: "stranger" },
              assignee: { __typename: "User", login: "lane-bot" },
            }],
          });
        }
        return assigneeGraphQl("pullRequest", { assignees: [] });
      }
      if (args[0] === "api" && args[1] === "-X" && args[2] === "POST" && args[3]?.endsWith("/comments")) {
        comments.push(args[5] ?? "");
        return "{}";
      }
      return "{}";
    };

    const count = await dispatchPrReviews({
      config: ASSIGNEE_CONFIG,
      work: {
        ...WORK,
        reviewers: [
          { agent: "cleo", meshId: "cleo-anima-cab0dbd4@host-1", login: "cleo-gotako[bot]" },
          { agent: "jade", meshId: "jade-anima-cab0dbd4@host-1", login: "jade-gotako[bot]" },
        ],
      },
      store: { listWorks: () => [] },
      mesh: { enqueue: async (job) => { enqueued.push(job); return { id: "rev-50", state: "queued", createdAt: 1_000 }; } },
      gh,
      log: (level, message, fields) => logs.push({ level, message, fields }),
      now: () => 1_000,
    });

    expect(calls[0]).toContain("--assignee");
    expect(calls[0]).toContain("lane-bot");
    expect(count).toBe(1);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.target).toEqual({ repo: "rfcclub/anima", kind: "pr", number: 50, headSha: head1 });
    expect(enqueued[0]!.excluded).toContain("cleo-anima-cab0dbd4@host-1");
    expect(comments).toEqual([
      `body=Dispatched review job \`rev-50\` for head \`${head1.slice(0, 8)}\` (assigned by \`orchestrator[bot]\`).`,
    ]);
    const disallowedLog = logs.find((entry) => entry.message === "PR review dispatch skipped: invalid or disallowed assignee" && entry.fields?.pr === 51);
    expect(disallowedLog?.fields?.actor).toBe("stranger");
    const unassignedLog = logs.find((entry) => entry.message === "PR review dispatch skipped: invalid or disallowed assignee" && entry.fields?.pr === 52);
    expect(unassignedLog?.fields?.reason).toBe("lane assignee not assigned");
  });

  test("issueStillNeedsWork honors assigneeMode for approved enhancements, bugs, unapproved issues, and unassignment", async () => {
    const body = "check assignee mode";
    const digest = issueDigest(body);
    const makeStillNeedsResponse = (opts: { labels: string[]; assignees: string[] }) => JSON.stringify({
      data: {
        repository: {
          issue: {
            state: "OPEN",
            body,
            labels: { nodes: opts.labels.map((name) => ({ name })), pageInfo: { hasNextPage: false } },
            assignees: { nodes: opts.assignees.map((login) => ({ login })), pageInfo: { hasNextPage: false } },
            closedByPullRequestsReferences: { nodes: [], pageInfo: { hasNextPage: false } },
          },
        },
      },
    });

    expect(await issueStillNeedsWork(
      async () => makeStillNeedsResponse({ labels: ["enhancement", "orca:approved"], assignees: ["lane-bot"] }),
      "rfcclub/anima", 60, digest, "orca:approved", undefined, undefined, { assigneeMode: { laneAssignee: "lane-bot" } },
    )).toBe(true);

    expect(await issueStillNeedsWork(
      async () => makeStillNeedsResponse({ labels: ["enhancement", "orca:approved"], assignees: [] }),
      "rfcclub/anima", 60, digest, "orca:approved", undefined, undefined, { assigneeMode: { laneAssignee: "lane-bot" } },
    )).toBe(false);

    expect(await issueStillNeedsWork(
      async () => makeStillNeedsResponse({ labels: ["bug"], assignees: ["lane-bot"] }),
      "rfcclub/anima", 60, digest, "orca:approved", undefined, undefined, { assigneeMode: { laneAssignee: "lane-bot" } },
    )).toBe(true);

    expect(await issueStillNeedsWork(
      async () => makeStillNeedsResponse({ labels: ["enhancement"], assignees: ["lane-bot"] }),
      "rfcclub/anima", 60, digest, "orca:approved", undefined, undefined, { assigneeMode: { laneAssignee: "lane-bot" } },
    )).toBe(false);
  });

  test("recoverCheckpointedWork revalidates allowed assigner before continueAfterLimit and replacement enqueue", async () => {
    const workRoot = mkdtempSync(join(tmpdir(), "pipeline-assignee-rec-"));
    try {
      const body = "checkpointed assignee recovery";
      const digest = issueDigest(body);
      const runCase = async (actorLogin: string, actorType: "User" | "Bot", initialState: "checkpointed" | "blocked") => {
        const record = workRecord({
          workId: "w686rec001",
          issue: 61,
          approvedDigest: digest,
          state: initialState,
          blockedReason: initialState === "blocked" ? "execution time limit reached" : null,
          sessionsUsed: 1,
          prNumber: null,
          root: workRoot,
        });
        const enqueued: Array<Record<string, any>> = [];
        const logs = logLines();
        let continueCalls = 0;

        const gh = async (args: string[]): Promise<string> => {
          if (args[0] === "issue" && args[1] === "list") {
            return JSON.stringify([{
              ...issue(61, body, ["enhancement", "orca:approved"], "2026-11-02T00:00:00Z"),
              assignees: [{ login: "lane-bot" }],
            }]);
          }
          if (args[0] === "api" && args[1] === "graphql") {
            const queryArg = args.find((a) => a.startsWith("query=")) ?? "";
            if (queryArg.includes("closedByPullRequestsReferences")) {
              return JSON.stringify({
                data: {
                  repository: {
                    issue: {
                      state: "OPEN",
                      body,
                      labels: { nodes: [{ name: "enhancement" }, { name: "orca:approved" }], pageInfo: { hasNextPage: false } },
                      assignees: { nodes: [{ login: "lane-bot" }], pageInfo: { hasNextPage: false } },
                      closedByPullRequestsReferences: { nodes: [], pageInfo: { hasNextPage: false } },
                    },
                  },
                },
              });
            }
            return assigneeGraphQl("issue", {
              events: [{
                __typename: "AssignedEvent",
                createdAt: "2026-11-02T01:00:00Z",
                actor: { __typename: actorType, login: actorLogin },
                assignee: { __typename: "User", login: "lane-bot" },
              }],
            });
          }
          return "{}";
        };

        const count = await dispatchApprovedIssues({
          config: ASSIGNEE_CONFIG,
          work: WORK,
          store: {
            listWorks: () => [record],
            listEvents: () => [],
            appendEvent: () => 1,
            setState: () => {},
            latestEndedSession: () => ({
              sessionId: "sess-1", workId: record.workId, no: 1, generation: 1, jobId: "job-old",
              author: "finn", provider: "agnes", model: "agnes-3.0-flash", stopCause: "max_reached",
              iterations: 1, execMs: 1_000, startedAt: "2026-11-02T00:00:00Z", endedAt: "2026-11-02T00:01:00Z",
            }),
            continueAfterLimit: () => {
              continueCalls += 1;
              record.state = "checkpointed";
              record.blockedReason = null;
              return true;
            },
          },
          mesh: {
            enqueue: async (job) => { enqueued.push(job); return { id: "job-new", state: "queued", createdAt: 1_000 }; },
            getJob: async () => ({ id: "job-old", state: "expired", claims: [] }),
          },
          gh,
          log: (level, message, fields) => logs.push({ level, message, fields }),
          now: () => 1_000,
        });
        return { count, enqueued, logs, continueCalls, state: record.state };
      };

      const disallowed = await runCase("stranger", "User", "blocked");
      expect(disallowed.count).toBe(0);
      expect(disallowed.enqueued).toHaveLength(0);
      expect(disallowed.continueCalls).toBe(0);
      expect(disallowed.state).toBe("blocked");
      const skipLog = disallowed.logs.find((entry) => entry.message === "issue dispatch skipped: invalid or disallowed assignee");
      expect(skipLog?.fields?.actor).toBe("stranger");

      const allowed = await runCase("orchestrator", "Bot", "checkpointed");
      expect(allowed.count).toBe(1);
      expect(allowed.enqueued).toHaveLength(1);
      expect(allowed.enqueued[0]!.workRef).toBe(`w686rec001.${digest}`);
    } finally {
      rmSync(workRoot, { recursive: true, force: true });
    }
  });

  test("recoverQueuedWork in assignee mode refuses replacement enqueue when assignment was replaced by a disallowed actor", async () => {
    const body = "queued orphan assignee recovery";
    const digest = issueDigest(body);
    const record = workRecord({
      workId: "w686que001",
      issue: 62,
      approvedDigest: digest,
      state: "queued",
      sessionsUsed: 0,
      prNumber: null,
    });
    const enqueued: Array<Record<string, any>> = [];
    const logs = logLines();

    const gh = async (args: string[]): Promise<string> => {
      if (args[0] === "issue" && args[1] === "list") {
        return JSON.stringify([{
          ...issue(62, body, ["enhancement", "orca:approved"], "2026-11-02T00:00:00Z"),
          assignees: [{ login: "lane-bot" }],
        }]);
      }
      if (args[0] === "api" && args[1] === "graphql") {
        return assigneeGraphQl("issue", {
          events: [{
            __typename: "AssignedEvent",
            createdAt: "2026-11-02T01:00:00Z",
            actor: { __typename: "User", login: "stranger" },
            assignee: { __typename: "User", login: "lane-bot" },
          }],
        });
      }
      return "{}";
    };

    const count = await dispatchApprovedIssues({
      config: ASSIGNEE_CONFIG,
      work: WORK,
      store: {
        listWorks: () => [record],
        listEvents: () => [],
        appendEvent: () => 1,
        setState: () => {},
      },
      mesh: {
        enqueue: async (job) => {
          enqueued.push(job);
          return { id: enqueued.length === 1 ? "job-expired" : "job-replacement", state: enqueued.length === 1 ? "expired" : "queued", createdAt: 1_000 };
        },
        getJob: async () => ({ id: "job-expired", state: "expired", claims: [] }),
      },
      gh,
      log: (level, message, fields) => logs.push({ level, message, fields }),
      now: () => 1_000,
    });

    expect(count).toBe(0);
    // Only the initial replay lookup for attempt 0 ran; no replacement attempt 1 was enqueued.
    expect(enqueued).toHaveLength(1);
    const skipLog = logs.find((entry) => entry.message === "issue dispatch skipped: invalid or disallowed assignee");
    expect(skipLog?.fields?.actor).toBe("stranger");
    expect(skipLog?.fields?.workId).toBe("w686que001");
  });

  test("verifyAssigneeDispatch wraps AssignedEvent fields in an inline fragment for both issues and pull requests", async () => {
    const queries: string[] = [];
    const gh = async (args: string[]): Promise<string> => {
      const queryArg = args.find((arg) => arg.startsWith("query=")) ?? "";
      queries.push(queryArg.slice("query=".length));
      const kind = queryArg.includes("pullRequest(") ? "pullRequest" : "issue";
      return assigneeGraphQl(kind);
    };

    const issueRes = await verifyAssigneeDispatch(gh, "rfcclub/anima", "issue", 10, "lane-bot", ["owner-user"]);
    const prRes = await verifyAssigneeDispatch(gh, "rfcclub/anima", "pr", 20, "lane-bot", ["owner-user"]);

    expect(issueRes).toEqual({ ok: true, actor: "owner-user" });
    expect(prRes).toEqual({ ok: true, actor: "owner-user" });
    expect(queries).toHaveLength(2);
    for (const q of queries) {
      expect(q).toContain("nodes{__typename ... on AssignedEvent{createdAt actor{__typename login} assignee{");
      expect(q).not.toMatch(/nodes\{[^}]*\bassignee\{/);
    }
    expect(queries[0]).toContain("issue(number:$number)");
    expect(queries[1]).toContain("pullRequest(number:$number)");
  });
});

describe("intent decision read retries a temporary GitHub outage (#1296)", () => {
  const enqueue = (enqueued: Array<Record<string, any>>) => ({
    enqueue: async (input: unknown) => {
      enqueued.push(input as Record<string, any>);
      return { id: `job-${enqueued.length}`, state: "queued", createdAt: Date.now() } as never;
    },
  });

  test("a 503 on the decision read followed by valid evidence makes exactly one normal decision", async () => {
    const enqueued: Array<Record<string, any>> = [];
    let reads = 0;
    const gh = async (args: string[]) => {
      if (args[0] === "api" && /\/issues\/7\/comments/.test(args[1] ?? "")) {
        reads += 1;
        if (reads === 1) throw new Error("gh api repos/rfcclub/anima/issues/7/comments exited 1: gh: Server Error (HTTP 503)");
        return "";
      }
      return JSON.stringify([issue(7, "body", ["orca:intent"])]);
    };
    const logs: string[] = [];
    const count = await dispatchIntentReviews({
      config: CONFIG, work: WORK, store: { listWorks: () => [] }, mesh: enqueue(enqueued), gh,
      log: (_level, message) => logs.push(message),
    });
    expect(reads).toBe(2);
    expect(count).toBe(1);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toMatchObject({ type: "review-intent", target: { number: 7 } });
    expect(logs).not.toContain("intent review decision read failed");
  });

  test("a decision read that stays unavailable dispatches nothing for it, and an unrelated intent stays eligible", async () => {
    const enqueued: Array<Record<string, any>> = [];
    let reads7 = 0;
    const gh = async (args: string[]) => {
      if (args[0] === "api" && /\/issues\/7\/comments/.test(args[1] ?? "")) {
        reads7 += 1;
        throw new Error("gh api repos/rfcclub/anima/issues/7/comments exited 1: gh: Server Error (HTTP 503)");
      }
      if (args[0] === "api" && /\/issues\/\d+\/comments/.test(args[1] ?? "")) return "";
      return JSON.stringify([issue(7, "body", ["orca:intent"]), issue(8, "other", ["orca:intent"])]);
    };
    const logs: string[] = [];
    const count = await dispatchIntentReviews({
      config: { ...CONFIG, maxIntentPerPoll: 5 }, work: WORK, store: { listWorks: () => [] }, mesh: enqueue(enqueued), gh,
      log: (_level, message) => logs.push(message),
    });
    // The cap of two retries is spent and the read is given up: issue 7 gets no job, issue 8 still does.
    expect(reads7).toBe(3);
    expect(count).toBe(1);
    expect(enqueued.map((job) => job.target.number)).toEqual([8]);
    expect(logs).toContain("intent review decision read failed");
  });

  test("an error that is not an outage is not retried", async () => {
    let reads = 0;
    const gh = async (args: string[]) => {
      if (args[0] === "api" && /\/issues\/7\/comments/.test(args[1] ?? "")) {
        reads += 1;
        throw new Error("gh api repos/rfcclub/anima/issues/7/comments exited 1: gh: Not Found (HTTP 404)");
      }
      return JSON.stringify([issue(7, "body", ["orca:intent"])]);
    };
    const count = await dispatchIntentReviews({
      config: CONFIG, work: WORK, store: { listWorks: () => [] }, mesh: enqueue([]), gh, log: () => {},
    });
    expect(reads).toBe(1);
    expect(count).toBe(0);
  });
});
