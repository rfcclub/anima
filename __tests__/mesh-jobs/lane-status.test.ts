/**
 * The lane always has something to do (rfcclub/anima#801). When no work holds a slot and no approved issue is
 * waiting, the lane records one `idle` event and offers the owner a candidate list: approved issues whose block is
 * retry-eligible first, then intents that already carry every required section, oldest first. One read returns the
 * slots, the blocked works with their raise status, and the candidates. Nothing here starts a work on an issue that
 * is not approved.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadWorkConfig } from "../../src/work/config";
import { WorkStore } from "../../src/work/store";
import { issueDigest12 } from "../../src/work/approval";
import { formatLaneStatus, hasIntentSections, laneFingerprint, laneStatus, retryEligible } from "../../src/mesh-jobs/lane-status";
import { currentBlockRaiseKey } from "../../src/work/block-raise";

let dir: string;
let store: WorkStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lane-status-"));
  store = WorkStore.open(":memory:", { rootBase: dir });
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

const FULL_INTENT = [
  "## Problem",
  "Something waits for a person.",
  "## Desired Outcome",
  "The lane always has something to do.",
  "## Non-Goals",
  "Approving intents automatically.",
].join("\n");

function issue(number: number, body: string | null, labels: string[], createdAt = "2026-11-01T00:00:00Z") {
  return { number, title: `issue ${number}`, body, createdAt, labels: labels.map((name) => ({ name })) };
}

/** The `gh issue list` answer for the approved poll, then for the intent poll. */
function github(approved: unknown[], intents: unknown[]) {
  const calls: string[][] = [];
  // The one GraphQL read the status makes is the merged-closing-PR probe for a blocked candidate; answer it the way
  // the dispatcher's own `issueStillNeedsWork` query is answered, with no closing pull request.
  const gh = async (args: string[]) => {
    calls.push(args);
    if (args[0] === "api" && args[1] === "graphql") {
      return JSON.stringify({ data: { repository: { issue: {
        closedByPullRequestsReferences: { nodes: [], pageInfo: { hasNextPage: false } } } } } });
    }
    return JSON.stringify(args.includes("orca:approved") ? approved : intents);
  };
  return { gh, calls };
}

/** A blocked work for the approval of `body`: the digest is the one dispatch would use for that issue text. */
function blockedWork(reason: string, issueNumber = 7, body = "body"): void {
  const work = store.createWork({ repo: "rfcclub/anima", issue: issueNumber, approvedDigest: issueDigest12(body), config: loadWorkConfig({}) }).work;
  store.setState(work.workId, "blocked", reason);
}

describe("required intent sections", () => {
  test("an intent with Problem, Desired Outcome and Non-Goals is complete", () => {
    expect(hasIntentSections(FULL_INTENT)).toBe(true);
  });

  test("an empty body or a missing section is not complete", () => {
    expect(hasIntentSections(null)).toBe(false);
    expect(hasIntentSections("")).toBe(false);
    expect(hasIntentSections(FULL_INTENT.replace("## Non-Goals", "## Notes"))).toBe(false);
  });

  test("headings are matched without regard to case or the wording of one document", () => {
    expect(hasIntentSections("## Problem\nx\n## Desired outcome\ny\n## Non-goals\nz")).toBe(true);
    expect(hasIntentSections("## Problem\nx\n## Outcome and scope\ny\n## Non-goals and limits\nz")).toBe(true);
  });
});

describe("retry eligibility", () => {
  test("only a limit or no-progress block may be retried automatically", () => {
    expect(retryEligible("limit")).toBe(true);
    expect(retryEligible("no-progress")).toBe(true);
    // A start-expired block is raised for a person: the work blocked because its re-dispatch bound was spent, so no
    // bounded step is left for the dispatcher to take (rfcclub/anima#801 review).
    expect(retryEligible("start-expired")).toBe(false);
    for (const cls of ["approval-changed", "actor-mismatch", "fallback-head", "operator", "other"] as const) {
      expect(retryEligible(cls)).toBe(false);
    }
  });
});

describe("lane status", () => {
  test("only blocked works and intents: one idle event, with the candidates oldest first", async () => {
    // Its work is blocked, so no approved issue is waiting to start: the lane is idle and offers what the owner can
    // approve from (the blocked work's own issue first, then the complete intents).
    blockedWork("no progress in 3 revise rounds", 9);
    const { gh, calls } = github(
      [issue(9, "body", ["orca:approved"], "2026-11-03T00:00:00Z")],
      [
        issue(12, FULL_INTENT, ["orca:intent"], "2026-11-05T00:00:00Z"),
        issue(11, FULL_INTENT, ["orca:intent"], "2026-11-04T00:00:00Z"),
        issue(13, "## Problem\nonly a problem", ["orca:intent"], "2026-11-02T00:00:00Z"),
      ],
    );
    const first = await laneStatus({ store, repos: ["rfcclub/anima"], gh });
    expect(first.idle).toBe(true);
    expect(first.candidates.map((candidate) => candidate.issue)).toEqual([9, 11, 12]);
    expect(first.candidates[0]!.kind).toBe("approved");
    expect(first.candidates.slice(1).every((candidate) => candidate.kind === "intent")).toBe(true);
    expect(store.listLaneEvents().filter((event) => event.kind === "idle")).toHaveLength(1);
    // Every candidate is an offer to the owner, never a start.
    expect(first.slots).toBe(0);

    await laneStatus({ store, repos: ["rfcclub/anima"], gh });
    expect(store.listLaneEvents().filter((event) => event.kind === "idle")).toHaveLength(1);
    expect(calls.length).toBe(4);
  });

  test("a blocked work is listed with its class and raise status, and its approved issue is a candidate", async () => {
    blockedWork("no progress in 3 revise rounds", 7, "blocked body");
    const { gh } = github(
      [issue(7, "blocked body", ["orca:approved"])],
      [issue(21, FULL_INTENT, ["orca:intent"]), issue(22, FULL_INTENT, ["orca:intent", "orca:backlog"])],
    );
    const status = await laneStatus({ store, repos: ["rfcclub/anima"], gh });
    // No work holds a slot and no approved issue waits to start: the lane is idle, and the read still lists everything.
    expect(status.idle).toBe(true);
    expect(status.blocked).toHaveLength(1);
    expect(status.blocked[0]).toMatchObject({ issue: 7, reasonClass: "no-progress", raised: "not-yet" });
    expect(status.candidates.map((candidate) => candidate.issue)).toEqual([7, 21]);
    expect(store.listLaneEvents().filter((event) => event.kind === "idle")).toHaveLength(1);
  });

  test("approved candidates are ordered by age, whatever order the poll returns them in", async () => {
    // Two blocked, retry-eligible works and one unattempted approval, all returned newest first by GitHub.
    blockedWork("no progress in 3 revise rounds", 16, "body 16");
    blockedWork("no progress in 3 revise rounds", 15, "body 15");
    const { gh } = github(
      [
        issue(16, "body 16", ["orca:approved"], "2026-11-06T00:00:00Z"),
        issue(17, "body 17", ["orca:approved"], "2026-11-03T00:00:00Z"),
        issue(15, "body 15", ["orca:approved"], "2026-11-02T00:00:00Z"),
      ],
      [],
    );
    const status = await laneStatus({ store, repos: ["rfcclub/anima"], gh });
    expect(status.candidates.map((candidate) => candidate.issue)).toEqual([15, 17, 16]);
    expect(status.candidates.map((candidate) => candidate.kind)).toEqual(["approved", "approved", "approved"]);
  });

  test("a work holding a slot means the lane is not idle", async () => {
    const work = store.createWork({ repo: "rfcclub/anima", issue: 8, approvedDigest: "d2d2d2d2d2d2", config: loadWorkConfig({}) }).work;
    store.setState(work.workId, "running");
    const { gh } = github([], []);
    const status = await laneStatus({ store, repos: ["rfcclub/anima"], gh });
    expect(status.slots).toBe(1);
    expect(status.idle).toBe(false);
    expect(store.listLaneEvents()).toHaveLength(0);
  });

  test("a failed poll is not read as an idle lane", async () => {
    const gh = async () => { throw new Error("gh failed"); };
    const status = await laneStatus({ store, repos: ["rfcclub/anima"], gh });
    expect(status.idle).toBe(false);
    expect(store.listLaneEvents()).toHaveLength(0);
  });

  test("a reply that parses to an error object is an unreadable poll, not a crash", async () => {
    // `gh` can answer 200 with an error object instead of a list. The parse succeeds, so walking it must stay inside
    // the same try: the read reports nothing about what waits instead of throwing out of the status read.
    const gh = async () => JSON.stringify({ message: "API rate limit exceeded" });
    const status = await laneStatus({ store, repos: ["rfcclub/anima"], gh });
    expect(status.idle).toBe(false);
    expect(status.candidates).toEqual([]);
    expect(store.listLaneEvents()).toHaveLength(0);
  });

  test("a start-expired block is raised for a person, not offered as a retry the lane would not take", async () => {
    // The work blocked because its start-job re-dispatch bound was spent: there is no bounded step left, so the
    // approved issue is not a retry candidate (rfcclub/anima#801 review). A no-progress block is.
    blockedWork("start job expired 3 times without running", 7, "body 7");
    blockedWork("no progress in 3 revise rounds", 8, "body 8");
    const { gh } = github(
      [issue(7, "body 7", ["orca:approved"]), issue(8, "body 8", ["orca:approved"])],
      [],
    );
    const status = await laneStatus({ store, repos: ["rfcclub/anima"], gh });
    // Two works created in the same millisecond are ordered by their ids, not by insertion: compare sorted.
    expect(status.blocked.map((work) => [work.issue, work.reasonClass]).sort((a, b) => Number(a[0]) - Number(b[0])))
      .toEqual([[7, "start-expired"], [8, "no-progress"]]);
    expect(status.candidates.map((candidate) => [candidate.issue, candidate.reason])).toEqual([[8, "no-progress"]]);
  });
});

describe("the status read reports the current block and the current approval", () => {
  test("a second block that has not been delivered is not reported as delivered", async () => {
    blockedWork("no progress in 3 revise rounds", 7);
    const work = store.listWorks()[0]!;
    // The first block was raised and delivered; the work then ran again and blocked the same way.
    store.appendEvent(work.workId, "block-raise-delivered", {
      key: currentBlockRaiseKey({ workId: work.workId, prHead: null, blockedReason: work.blockedReason }, store.listEvents(work.workId)),
    });
    store.setState(work.workId, "running");
    store.setState(work.workId, "blocked", "no progress in 3 revise rounds");
    const { gh } = github([issue(7, "body", ["orca:approved"])], []);
    const status = await laneStatus({ store, repos: ["rfcclub/anima"], gh });
    // The current block is a different episode: its own raise has not gone out.
    expect(status.blocked[0]).toMatchObject({ issue: 7, raised: "not-yet" });
  });

  test("an edited, re-approved issue waits to start instead of hiding behind the old work", async () => {
    // The work belongs to the older text; the issue has since been edited and approved again. The dispatcher's
    // gate is *any* open work for the issue, not just one for this digest (rfcclub/anima#801 review).
    blockedWork("no progress in 3 revise rounds", 7, "the old body");
    const { gh } = github([issue(7, "the new body", ["orca:approved"])], []);
    const status = await laneStatus({ store, repos: ["rfcclub/anima"], gh, work: { author: "worker", authorMeshId: "worker@mesh" } as never });
    // The old work is blocked, not open, so the dispatcher would start the edited approval: the lane is not idle.
    expect(status.idle).toBe(false);
    expect(status.candidates.map((candidate) => candidate.issue)).toContain(7);
    // The old block answers the older approval: the fresh approval is not offered as its retry, but as unattempted
    // (rfcclub/anima#801 review).
    expect(status.candidates.find((candidate) => candidate.issue === 7)!.reason).toBe("unattempted");
    expect(status.blocked[0]).toMatchObject({ issue: 7, reasonClass: "no-progress" });
  });

  test("an issue labelled both approved and intent still waits to start as an approved issue", async () => {
    // The approval label wins: the issue is dispatchable now, so it must not be hidden behind the intent draft poll
    // (rfcclub/anima#801 review).
    const { gh } = github([issue(7, "body", ["orca:intent", "orca:approved"])], [issue(7, "body", ["orca:intent", "orca:approved"])]);
    const status = await laneStatus({ store, repos: ["rfcclub/anima"], gh, work: { author: "worker", authorMeshId: "worker@mesh" } as never });
    expect(status.idle).toBe(false);
    // It is offered once, as the approved start it is, never as an intent to approve.
    expect(status.candidates.map((candidate) => [candidate.issue, candidate.kind, candidate.reason]))
      .toEqual([[7, "approved", "unattempted"]]);
    expect(store.listLaneEvents().filter((event) => event.kind === "idle")).toHaveLength(0);
  });

  test("a configured parked label keeps an issue out of the candidate list", async () => {
    // The pipeline config may name another parked label; the status read must use that one, not the default, or a
    // parked issue leaks into the candidates the owner is offered (rfcclub/anima#801 review).
    const { gh } = github(
      [issue(7, "body", ["orca:approved", "orca:hold"])],
      [issue(8, FULL_INTENT, ["orca:intent", "orca:hold"]), issue(9, FULL_INTENT, ["orca:intent"])],
    );
    const status = await laneStatus({ store, repos: ["rfcclub/anima"], gh, parkedLabel: "orca:hold" });
    expect(status.candidates.map((candidate) => candidate.issue)).toEqual([9]);
    // The default label is not parked when the config names another one.
    const other = github([issue(7, "body", ["orca:approved", "orca:backlog"])], []);
    const withHold = await laneStatus({ store, repos: ["rfcclub/anima"], gh: other.gh, parkedLabel: "orca:hold" });
    expect(withHold.candidates.map((candidate) => candidate.issue)).toEqual([7]);
  });

  test("an approved issue whose current work exists is not waiting to start", async () => {
    blockedWork("no progress in 3 revise rounds", 7, "body");
    const { gh } = github([issue(7, "body", ["orca:approved"])], []);
    const status = await laneStatus({ store, repos: ["rfcclub/anima"], gh });
    expect(status.idle).toBe(true);
  });
});

describe("an issue the poll returns without a body", () => {
  test("a null or empty body is read as no text instead of failing the status read", async () => {
    // GitHub returns a null body for an issue created without one: the read must not crash on it.
    blockedWork("no progress in 3 revise rounds", 7, "");
    const { gh } = github(
      [issue(7, null, ["orca:approved"]), issue(8, null, ["orca:approved"])],
      [issue(21, null, ["orca:intent"])],
    );
    const status = await laneStatus({ store, repos: ["rfcclub/anima"], gh });
    // The blocked work's approval is the empty body, so it is a retry candidate; issue 8 has no work and waits.
    expect(status.blocked.map((work) => work.issue)).toEqual([7]);
    expect(status.candidates.map((candidate) => candidate.issue)).toEqual([7, 8]);
    expect(status.candidates.find((candidate) => candidate.issue === 8)!.reason).toBe("unattempted");
  });
});

describe("the idle record carries a canonical string", () => {
  test("the fingerprint is built from validated candidates only, sorted", () => {
    expect(laneFingerprint([
      { repo: "z/repo", issue: 2 }, { repo: "a/repo", issue: 5 }, { repo: "A/Repo", issue: 1 },
    ])).toBe("a/repo#1,a/repo#5,z/repo#2");
    // A row that is not of the expected shape is left out rather than written as free text.
    expect(laneFingerprint([{ repo: "not a repo\n{}", issue: 1 }])).toBe("");
  });
});

describe("the pipeline records an idle lane without starting anything", () => {
  test("a blocked work plus a complete intent records idle and enqueues no job", async () => {
    blockedWork("no progress in 3 revise rounds", 9);
    const enqueued: Array<Record<string, unknown>> = [];
    const gh = async (args: string[]) => JSON.stringify(args.includes("orca:approved")
      ? []
      : [issue(11, FULL_INTENT, ["orca:intent"], "2026-11-04T00:00:00Z")]);
    const { recordLaneStatus } = await import("../../src/mesh-jobs/pipeline");
    await recordLaneStatus({
      config: { repos: ["rfcclub/anima"], reviewRepos: [], intervalMs: 300_000, issueLabel: "orca:approved",
        intentLabel: "orca:intent", notBefore: 0, maxPerPoll: 3, maxIntentPerPoll: 2, maxReviewPerPoll: 3 },
      work: { author: "finn", authorMeshId: "finn@anima", enqueuer: "finn", base: "master", reviewers: [] } as never,
      store: store as never,
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1" } as never; } },
      gh, log: () => {},
    });
    expect(store.listLaneEvents().filter((event) => event.kind === "idle")).toHaveLength(1);
    expect(enqueued).toHaveLength(0);
    const status = await laneStatus({ store, repos: ["rfcclub/anima"], gh });
    expect(status.candidates.map((candidate) => candidate.issue)).toEqual([11]);
  });
});

describe("the pipeline records the lane with the configured parked label", () => {
  test("the automatic status read parks the label the config names, not the default", async () => {
    // The pipeline config names another parked label: the automatic idle record must read it, or a parked issue is
    // counted as waiting and the lane never records the idle it is in (rfcclub/anima#801 review).
    const enqueued: Array<Record<string, unknown>> = [];
    const gh = async (args: string[]) => JSON.stringify(args.includes("orca:approved")
      ? [issue(7, "body", ["orca:approved", "orca:hold"])]
      : []);
    const { recordLaneStatus } = await import("../../src/mesh-jobs/pipeline");
    await recordLaneStatus({
      config: { repos: ["rfcclub/anima"], reviewRepos: [], intervalMs: 300_000, issueLabel: "orca:approved",
        intentLabel: "orca:intent", parkedLabel: "orca:hold", notBefore: 0,
        maxPerPoll: 3, maxIntentPerPoll: 2, maxReviewPerPoll: 3 },
      work: { author: "finn", authorMeshId: "finn@anima", enqueuer: "finn", base: "master", reviewers: [] } as never,
      store: store as never,
      mesh: { enqueue: async (input) => { enqueued.push(input); return { id: "job-1" } as never; } },
      gh, log: () => {},
    } as never);
    expect(store.listLaneEvents().filter((event) => event.kind === "idle")).toHaveLength(1);
    expect(enqueued).toHaveLength(0);
    const status = await laneStatus({ store, repos: ["rfcclub/anima"], gh, parkedLabel: "orca:hold" });
    expect(status.idle).toBe(true);
    expect(status.candidates).toEqual([]);
  });
});

describe("the pipeline reads the lane with the dispatcher's own stall window", () => {
  test("recordLaneStatus forwards reviseStallMs, so its slot count matches the dispatch", async () => {
    // Eve reproduced this at 80147aba: with a 10-minute configured stall a revision 30 minutes old no longer holds a
    // slot, but a read on the 2-hour default counts one and reports `idle: false`. The automatic record must pass the
    // dispatcher's own bound through, or it writes the opposite of what the dispatch sees (rfcclub/anima#801 review).
    const work = store.createWork({ repo: "rfcclub/anima", issue: 92, approvedDigest: issueDigest12("revising"),
      config: loadWorkConfig({ author: "finn" }) }).work;
    store.recordPullRequest(work.workId, { number: 92, head: "c".repeat(40), url: "https://example.test/pull/92" });
    store.setState(work.workId, "revising");
    store.appendEvent(work.workId, "revise-dispatched", { head: "c".repeat(40) });
    const now = () => Date.parse(work.updatedAt) + 30 * 60_000;
    const gh = async () => JSON.stringify([]);
    const { recordLaneStatus } = await import("../../src/mesh-jobs/pipeline");
    const deps = {
      config: { repos: ["rfcclub/anima"], reviewRepos: [], intervalMs: 300_000, issueLabel: "orca:approved",
        intentLabel: "orca:intent", notBefore: 0, maxPerPoll: 3, maxIntentPerPoll: 2, maxReviewPerPoll: 3 },
      work: { author: "finn", authorMeshId: "finn@anima", enqueuer: "finn", base: "master", reviewers: [] } as never,
      store: store as never,
      mesh: { enqueue: async () => ({ id: "job-1" }) as never },
      gh, log: () => {}, now,
    };

    // The two-hour default counts the stalled revision, so the lane is not idle and no `idle` event is written.
    await recordLaneStatus({ ...deps } as never);
    expect(store.listLaneEvents().filter((event) => event.kind === "idle")).toHaveLength(0);

    // The dispatcher's 10-minute window says the revision stalled: no slot is held and the idle stretch is recorded.
    await recordLaneStatus({ ...deps, reviseStallMs: 10 * 60_000 } as never);
    expect(store.listLaneEvents().filter((event) => event.kind === "idle")).toHaveLength(1);
  });
});

describe("the one-call status read", () => {
  test("one line carries the slots, the blocked works with their raise status and the candidates", async () => {
    blockedWork("no progress in 3 revise rounds", 9);
    const { gh } = github([issue(9, "body", ["orca:approved"])], [issue(11, FULL_INTENT, ["orca:intent"])]);
    const status = await laneStatus({ store, repos: ["rfcclub/anima"], gh });
    const line = formatLaneStatus(status);
    expect(line.includes("\n")).toBe(false);
    const parsed = JSON.parse(line);
    expect(parsed).toMatchObject({ slots: 0, idle: true });
    expect(parsed.blocked[0]).toMatchObject({ issue: 9, reasonClass: "no-progress" });
    expect(parsed.candidates.map((candidate: { issue: number }) => candidate.issue)).toEqual([9, 11]);
  });
});

describe("the poll reads the whole labelled set and the one shared parked label", () => {
  test("the labelled poll is not cut at 100 issues", async () => {
    // The lane reads a repository with more than three hundred open issues; a 100-row poll would truncate the
    // candidates the owner is offered (rfcclub/anima#801 review).
    const { gh, calls } = github([], []);
    await laneStatus({ store, repos: ["rfcclub/anima"], gh });
    expect(calls).toHaveLength(2);
    for (const args of calls) {
      const limit = args[args.indexOf("--limit") + 1];
      expect(Number(limit)).toBeGreaterThan(100);
      // `gh issue list` has no `--paginate` flag: the page size is raised through `--limit`, which it follows itself.
      expect(args).not.toContain("--paginate");
    }
  });

  test("the default parked label is the constant the dispatcher reads", async () => {
    // One constant for both readers: a change to it cannot leave the status read offering an issue the dispatcher
    // would never start, so the status read names it and never its own copy of the value (rfcclub/anima#801 review).
    const { PARKED_LABEL } = await import("../../src/mesh-jobs/labels");
    expect(PARKED_LABEL).toBe("orca:backlog");
    const { PARKED_LABEL: reExported } = await import("../../src/mesh-jobs/pipeline");
    expect(reExported).toBe(PARKED_LABEL);
    // A default of its own would drift from the constant unnoticed; the source may still explain itself in a comment.
    const source = readFileSync(new URL("../../src/mesh-jobs/lane-status.ts", import.meta.url), "utf8");
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
    expect(code).toContain('import { PARKED_LABEL } from "./labels";');
    expect(code).not.toContain('"orca:backlog"');
    // And the read still parks the default label.
    const { gh } = github([issue(7, "body", ["orca:approved", "orca:backlog"])], []);
    const status = await laneStatus({ store, repos: ["rfcclub/anima"], gh });
    expect(status.candidates).toEqual([]);
  });
});

describe("an idle stretch is a stretch, not the last fingerprint", () => {
  test("leaving idle and idling again with the same candidates records a new idle event", async () => {
    blockedWork("no progress in 3 revise rounds", 9);
    const { gh } = github([issue(9, "body", ["orca:approved"])], []);
    const first = await laneStatus({ store, repos: ["rfcclub/anima"], gh });
    expect(first.idle).toBe(true);
    expect(store.listLaneEvents().filter((event) => event.kind === "idle")).toHaveLength(1);

    // The lane becomes active: a work holds a slot. The exit from the idle stretch is recorded.
    const running = store.createWork({ repo: "rfcclub/anima", issue: 10, approvedDigest: "d3d3d3d3d3d3", config: loadWorkConfig({}) }).work;
    store.setState(running.workId, "running");
    const active = await laneStatus({ store, repos: ["rfcclub/anima"], gh });
    expect(active.idle).toBe(false);
    expect(store.listLaneEvents().map((event) => event.kind)).toEqual(["idle", "idle-end"]);

    // Still active on a second poll: nothing more is written for the same stretch.
    await laneStatus({ store, repos: ["rfcclub/anima"], gh });
    expect(store.listLaneEvents().map((event) => event.kind)).toEqual(["idle", "idle-end"]);

    // The work ends and the lane is idle again with the same candidates: this is a new stretch, so a new record.
    store.setState(running.workId, "blocked", "operator stopped it");
    const again = await laneStatus({ store, repos: ["rfcclub/anima"], gh });
    expect(again.idle).toBe(true);
    expect(store.listLaneEvents().filter((event) => event.kind === "idle")).toHaveLength(2);
  });
});

describe("a candidate says who can act, from the dispatcher's own bounded-step conditions", () => {
  const pool = {
    author: "finn", authorMeshId: "finn@anima",
    extraAuthors: [{ agent: "vesta", meshId: "vesta@anima" }],
  } as never;
  const atCheckpoint = (head: string) => (_tree: string, args: string[]): string => (args[0] === "rev-parse" ? `${head}\n` : "");

  /** A blocked work that ran one session which stopped at a trusted checkpoint. */
  function stalled(reason: string, issueNumber: number, head = "c".repeat(40)): string {
    const work = store.createWork({ repo: "rfcclub/anima", issue: issueNumber, approvedDigest: issueDigest12("body"),
      config: loadWorkConfig({}) }).work;
    const reserved = store.reserveSession(work.workId, { jobId: "old", claimId: "claim-old" });
    if (!reserved.ok) throw new Error(reserved.reason);
    store.closeSession(reserved.session.sessionId, { iterations: 1, execMs: 10, stopCause: "done" });
    store.recordStop({ sessionId: reserved.session.sessionId, workId: work.workId, adapter: "local", stopCause: "done",
      cessation: "proven", cessationCheck: null, head, status: "", evidence: "unavailable", trusted: true, interrupted: false });
    store.setState(work.workId, "blocked", reason);
    return work.workId;
  }

  test("a no-progress block the dispatcher would retry is marked for the lane", async () => {
    stalled("no progress in 3 revise rounds", 7);
    const { gh } = github([issue(7, "body", ["orca:approved"])], []);
    const status = await laneStatus({ store, repos: ["rfcclub/anima"], gh, work: pool, readTree: atCheckpoint("c".repeat(40)) });
    expect(status.candidates.map((candidate) => [candidate.issue, candidate.action])).toEqual([[7, "lane"]]);
  });

  test("the same block without another configured author needs the owner, not a retry the dispatcher refuses", async () => {
    // The dispatcher's `needsRetry` has no other author to move the work to: it takes no step, so the candidate is
    // the owner's (rfcclub/anima#801 review).
    stalled("no progress in 3 revise rounds", 7);
    const { gh } = github([issue(7, "body", ["orca:approved"])], []);
    const solo = { author: "finn", authorMeshId: "finn@anima" } as never;
    const status = await laneStatus({ store, repos: ["rfcclub/anima"], gh, work: solo, readTree: atCheckpoint("c".repeat(40)) });
    expect(status.candidates.map((candidate) => [candidate.issue, candidate.action])).toEqual([[7, "owner"]]);
  });

  test("a no-progress block whose checkpoint cannot be verified needs the owner", async () => {
    stalled("no progress in 3 revise rounds", 7);
    const { gh } = github([issue(7, "body", ["orca:approved"])], []);
    // The tree no longer matches the stop, so the dispatcher would leave the work blocked and touch nothing.
    const status = await laneStatus({ store, repos: ["rfcclub/anima"], gh, work: pool, readTree: atCheckpoint("d".repeat(40)) });
    expect(status.candidates.map((candidate) => [candidate.issue, candidate.action])).toEqual([[7, "owner"]]);
  });

  test("a limit block continues for the lane only while the dispatcher's own conditions hold", async () => {
    // A work carries no per-work continuation allowance any more (rfcclub/anima#776): the dispatcher's continuation
    // branch reads the block reason and the work root, and the next session is decided by the agent's budget. The
    // read offers the same step under the same conditions, and stops offering it when the root is gone.
    const workId = stalled("execution time limit reached", 7);
    const work = store.getWork(workId)!;
    mkdirSync(work.root, { recursive: true });
    const { gh } = github([issue(7, "body", ["orca:approved"])], []);
    const first = await laneStatus({ store, repos: ["rfcclub/anima"], gh, work: pool });
    expect(first.candidates.map((candidate) => [candidate.issue, candidate.action])).toEqual([[7, "lane"]]);

    // Without its root the dispatcher cannot continue it, so the candidate is the owner's.
    rmSync(work.root, { recursive: true, force: true });
    const gone = await laneStatus({ store, repos: ["rfcclub/anima"], gh, work: pool });
    expect(gone.candidates.map((candidate) => [candidate.issue, candidate.action])).toEqual([[7, "owner"]]);
  });

  test("a limit block is not marked for the lane while other works hold the backlog slots", async () => {
    // The dispatcher continues a blocked backlog work only while fewer works than `BACKLOG_IN_FLIGHT_LIMIT` hold a
    // slot; with the slots taken it defers. The read must not advertise the continuation as the lane's step then
    // (rfcclub/anima#801 review).
    const workId = stalled("execution time limit reached", 7);
    mkdirSync(store.getWork(workId)!.root, { recursive: true });
    const { gh } = github([issue(7, "body", ["orca:approved"])], []);
    const free = await laneStatus({ store, repos: ["rfcclub/anima"], gh, work: pool });
    expect(free.candidates.map((candidate) => [candidate.issue, candidate.action])).toEqual([[7, "lane"]]);

    // Only works that already continued from a limit block count against the backlog limit (#844).
    for (const number of [21, 22]) {
      const other = store.createWork({ repo: "rfcclub/anima", issue: number, approvedDigest: issueDigest12(`body ${number}`),
        config: loadWorkConfig({}) }).work;
      store.setState(other.workId, "running");
      store.appendEvent(other.workId, "limit-continuation", {});
    }
    const busy = await laneStatus({ store, repos: ["rfcclub/anima"], gh, work: pool });
    expect(busy.slots).toBe(2);
    expect(busy.candidates.map((candidate) => [candidate.issue, candidate.action])).toEqual([[7, "owner"]]);
  });

  test("an unattempted approval is offered to the lane only when every dispatch gate lets it start", async () => {
    // The dispatcher drops an `orca:assigned` issue, an issue carrying a `claimed:<agent>` label, one created before
    // `notBefore`, and every start when no configured author is free. A `lane` offer must not survive any of those
    // gates, or the read promises a start the dispatch never makes (rfcclub/anima#801 review).
    const pool = { author: "worker", authorMeshId: "worker@mesh" } as unknown as MeshJobsWorkConfig;
    const { gh } = github([
      issue(11, "body 11", ["orca:approved", "claimed:aria"]),
      issue(12, "body 12", ["orca:approved", "orca:assigned"]),
      issue(13, "body 13", ["orca:approved"], "2020-01-01T00:00:00Z"),
      issue(14, "body 14", ["orca:approved"]),
    ], []);
    const status = await laneStatus({
      store, repos: ["rfcclub/anima"], gh, work: pool,
      notBefore: Date.parse("2026-01-01T00:00:00Z"),
    });
    // Oldest first: #13 (2020) precedes the 2026 issues. Each gated issue is the owner's; only #14 is the lane's.
    expect(status.candidates.map((candidate) => [candidate.issue, candidate.action]))
      .toEqual([[13, "owner"], [11, "owner"], [12, "owner"], [14, "lane"]]);

    // Assignee mode needs a remote verification this read does not make: the start is the owner's to confirm.
    const assignedMode = await laneStatus({ store, repos: ["rfcclub/anima"], gh, work: pool, dispatchMode: "assignee" });
    expect(assignedMode.candidates.map((candidate) => candidate.action).every((action) => action === "owner")).toBe(true);

    // Every configured author busy with a pull request: the dispatcher defers, so the read offers the owner's action.
    const busy = store.createWork({ repo: "rfcclub/anima", issue: 90, approvedDigest: issueDigest12("busy"),
      config: loadWorkConfig({ author: "worker" }) }).work;
    store.recordPullRequest(busy.workId, { number: 90, head: "a".repeat(40), url: "https://example.test/pull/90" });
    store.setState(busy.workId, "running");
    const deferred = await laneStatus({ store, repos: ["rfcclub/anima"], gh, work: pool });
    expect(deferred.candidates.find((candidate) => candidate.issue === 14)!.action).toBe("owner");
  });

  test("an edited approval behind a live work is the owner's, and the lane stays idle", async () => {
    // The dispatcher skips on *any* open work for the issue number, whatever its approval digest, except the one case
    // it resolves: a single `queued` work that never started for older text is superseded and the edited approval
    // starts (rfcclub/anima#801 review). The read must say the same thing, and count only its own starts as work.
    const pool = { author: "worker", authorMeshId: "worker@mesh" } as unknown as MeshJobsWorkConfig;
    for (const state of ["running", "checkpointed", "in-review"] as const) {
      const live = store.createWork({ repo: "rfcclub/anima", issue: 60, approvedDigest: issueDigest12("old text"),
        config: loadWorkConfig({ author: "worker" }) }).work;
      store.setState(live.workId, state);
      const { gh } = github([issue(60, "new text", ["orca:approved"])], []);
      const status = await laneStatus({ store, repos: ["rfcclub/anima"], gh, work: pool });
      // The issue is still shown to the owner, but as the owner's decision: the read never promises the start.
      expect(status.candidates.map((candidate) => [candidate.issue, candidate.action])).toEqual([[60, "owner"]]);
      store.setState(live.workId, "accepted");
    }

    // A single queued work that never started for older text: the dispatcher supersedes it and starts the approval.
    const stale = store.createWork({ repo: "rfcclub/anima", issue: 61, approvedDigest: issueDigest12("old text"),
      config: loadWorkConfig({ author: "worker" }) }).work;
    expect(store.getWork(stale.workId)!.sessionsUsed).toBe(0);
    const queued = github([issue(61, "new text", ["orca:approved"])], []);
    const started = await laneStatus({ store, repos: ["rfcclub/anima"], gh: queued.gh, work: pool });
    expect(started.candidates.map((candidate) => [candidate.issue, candidate.action])).toEqual([[61, "lane"]]);
    expect(started.idle).toBe(false);
  });

  test("an approved issue outside the configured lane label is never offered as a lane start", async () => {
    // The dispatcher polls with `--label <laneLabel>` and drops an issue without it, so such an issue is never
    // started; the read must not offer it as a start of its own (rfcclub/anima#801 review).
    const pool = { author: "worker", authorMeshId: "worker@mesh" } as unknown as MeshJobsWorkConfig;
    const { gh } = github([
      issue(80, "outside", ["orca:approved"]),
      issue(81, "inside", ["orca:approved", "orca:lane"]),
    ], []);
    const status = await laneStatus({ store, repos: ["rfcclub/anima"], gh, work: pool, laneLabel: "orca:lane" });
    expect(status.candidates.map((candidate) => [candidate.issue, candidate.action])).toEqual([[81, "lane"]]);
  });

  test("owner-only approvals keep the lane idle when it has nothing of its own to start", async () => {
    // With only an `orca:assigned` approval and no pool author free, the lane can start nothing, so it is idle: the
    // offer is still listed for the owner, but it must not suppress the idle signal (rfcclub/anima#801 review).
    const pool = { author: "worker", authorMeshId: "worker@mesh" } as unknown as MeshJobsWorkConfig;
    const { gh } = github([issue(81, "body 81", ["orca:approved", "orca:assigned"])], []);
    const status = await laneStatus({ store, repos: ["rfcclub/anima"], gh, work: pool });
    expect(status.candidates.map((candidate) => [candidate.issue, candidate.action])).toEqual([[81, "owner"]]);
    expect(status.idle).toBe(true);
    expect(store.listLaneEvents().filter((event) => event.kind === "idle")).toHaveLength(1);
  });

  test("a blocked work the lane may continue keeps the lane from being called idle", async () => {
    // A blocked work whose bounded step the dispatcher takes is a start the lane offers itself, so it is not an idle
    // lane even with no slot held and no unattempted approval waiting (rfcclub/anima#801 review).
    const workId = stalled("execution time limit reached", 7);
    mkdirSync(store.getWork(workId)!.root, { recursive: true });
    const { gh } = github([issue(7, "body", ["orca:approved"])], []);
    const status = await laneStatus({ store, repos: ["rfcclub/anima"], gh, work: pool });
    expect(status.candidates.map((candidate) => [candidate.issue, candidate.action])).toEqual([[7, "lane"]]);
    expect(status.slots).toBe(0);
    expect(status.idle).toBe(false);
  });

  test("a blocked work the dispatcher would re-read as ineligible is the owner's, not the lane's", async () => {
    // The continuation branch re-reads the issue (`issueStillNeedsWork`, `verifyAssigneeDispatch`) before it enqueues,
    // so the bounded step alone is not the answer: an issue now carrying a claim, an `orca:assigned` label or a stale
    // cutoff is the owner's to resolve (rfcclub/anima#801 review).
    const workId = stalled("execution time limit reached", 7);
    mkdirSync(store.getWork(workId)!.root, { recursive: true });
    const { gh } = github([issue(7, "body", ["orca:approved", "claimed:aria"])], []);
    const claimed = await laneStatus({ store, repos: ["rfcclub/anima"], gh, work: pool });
    expect(claimed.candidates.map((candidate) => [candidate.issue, candidate.action])).toEqual([[7, "owner"]]);

    const other = github([issue(7, "body", ["orca:approved", "orca:assigned"])], []);
    const assigned = await laneStatus({ store, repos: ["rfcclub/anima"], gh: other.gh, work: pool });
    expect(assigned.candidates.map((candidate) => [candidate.issue, candidate.action])).toEqual([[7, "owner"]]);
  });

  test("a continuation accepts the work's own claim and refuses a foreign one", async () => {
    // A limit block keeps its own `claimed:<author>` label, and `issueStillNeedsWork` is called with
    // `claimLabelFor(record.author)`, so the work's own claim is the normal state of the very works this read is
    // about; only a foreign claim refuses the continuation (`pipeline.ts:761`, covered by the pipeline's own
    // "own claimed:<author> does not block ... issueStillNeedsWork"). An unattempted start has no author of its own,
    // so the dispatcher's start path (`issueIsLaneEligible`) reads any claim as another agent's
    // (rfcclub/anima#801 review).
    const workId = stalled("execution time limit reached", 7);
    mkdirSync(store.getWork(workId)!.root, { recursive: true });
    const own = github([issue(7, "body", ["orca:approved", "claimed:finn"])], []);
    const mine = await laneStatus({ store, repos: ["rfcclub/anima"], gh: own.gh, work: pool });
    expect(mine.candidates.map((candidate) => [candidate.issue, candidate.action])).toEqual([[7, "lane"]]);
    expect(mine.idle).toBe(false);

    // A claim held by another agent is exactly what the dispatcher's re-read refuses.
    const foreign = github([issue(7, "body", ["orca:approved", "claimed:aria"])], []);
    const theirs = await laneStatus({ store, repos: ["rfcclub/anima"], gh: foreign.gh, work: pool });
    expect(theirs.candidates.map((candidate) => [candidate.issue, candidate.action])).toEqual([[7, "owner"]]);
  });

  test("an unattempted start reads any claim label as another agent's", async () => {
    // The start path has no own author to excuse, so `issueIsLaneEligible` refuses every `claimed:*` label; a start
    // offered as `lane` behind a claim would be a start the dispatcher skips (rfcclub/anima#801 review).
    const { gh } = github([issue(15, "body 15", ["orca:approved", "claimed:finn"])], []);
    const status = await laneStatus({ store, repos: ["rfcclub/anima"], gh, work: pool });
    expect(status.candidates.map((candidate) => [candidate.issue, candidate.action])).toEqual([[15, "owner"]]);
  });

  test("a merged pull request already closing the issue makes the blocked step the owner's", async () => {
    // The last gate needs a remote read: `issueStillNeedsWork` refuses an issue whose closing pull request is merged,
    // so the dispatcher takes no continuation. The read runs the same query and, when it cannot answer, fails closed
    // (rfcclub/anima#801 review).
    const workId = stalled("execution time limit reached", 7);
    mkdirSync(store.getWork(workId)!.root, { recursive: true });
    const probeArgs: string[][] = [];
    const mergedGh = async (args: string[]) => {
      if (args[0] === "api" && args[1] === "graphql") {
        probeArgs.push(args);
        return JSON.stringify({ data: { repository: { issue: {
          closedByPullRequestsReferences: { nodes: [{ merged: true }], pageInfo: { hasNextPage: false } } } } } });
      }
      return JSON.stringify(args.includes("orca:approved") ? [issue(7, "body", ["orca:approved"])] : []);
    };
    const status = await laneStatus({ store, repos: ["rfcclub/anima"], gh: mergedGh, work: pool });
    // The probe binds its variables the way the dispatcher's own `issueStillNeedsWork` does: `-F` for the typed
    // `$number:Int!`, `-f` for the strings. `-F` is not "read a file" — only an `@`-prefixed value is a filename — and
    // `$number` is an `Int!`, so a raw string would be refused by the API and the probe would answer nothing
    // (rfcclub/anima#801 review).
    expect(probeArgs[0]![probeArgs[0]!.indexOf("number=7") - 1]).toBe("-F");
    expect(status.candidates.map((candidate) => [candidate.issue, candidate.action])).toEqual([[7, "owner"]]);
    // Nothing of the lane's own is left, so the lane records its idle state.
    expect(status.idle).toBe(true);

    // An unreadable answer blocks the step too, the same way the dispatcher fails closed — but it is not an idle
    // lane: an unreadable probe proves nothing about the work behind the block, so no idle claim is made and no
    // `idle` event is written (rfcclub/anima#801 review).
    const unreadableGh = async (args: string[]) => {
      if (args[0] === "api" && args[1] === "graphql") throw new Error("graphql failed");
      return JSON.stringify(args.includes("orca:approved") ? [issue(7, "body", ["orca:approved"])] : []);
    };
    // The first read already recorded its idle stretch; an unreadable probe must add nothing to it — neither a new
    // `idle` nor an `idle-end` that would close a stretch nothing proved had ended.
    const before = store.listLaneEvents().length;
    const closed = await laneStatus({ store, repos: ["rfcclub/anima"], gh: unreadableGh, work: pool });
    expect(closed.candidates.map((candidate) => [candidate.issue, candidate.action])).toEqual([[7, "owner"]]);
    expect(closed.idle).toBe(false);
    expect(store.listLaneEvents().length).toBe(before);
  });

  test("a closing-PR node the dispatcher would refuse makes the blocked step the owner's", async () => {
    // `issueStillNeedsWork` allows only when every node reports `merged === false`; a node whose `merged` is missing
    // or null is refused there, so the read must refuse it too instead of calling "some node merged" the whole
    // predicate (rfcclub/anima#801 review).
    const workId = stalled("execution time limit reached", 8);
    mkdirSync(store.getWork(workId)!.root, { recursive: true });
    for (const nodes of [[{}], [{ merged: null }], [null]] as unknown[][]) {
      const gh = async (args: string[]) => {
        if (args[0] === "api" && args[1] === "graphql") {
          return JSON.stringify({ data: { repository: { issue: {
            closedByPullRequestsReferences: { nodes, pageInfo: { hasNextPage: false } } } } } });
        }
        return JSON.stringify(args.includes("orca:approved") ? [issue(8, "body", ["orca:approved"])] : []);
      };
      const status = await laneStatus({ store, repos: ["rfcclub/anima"], gh, work: pool });
      expect(status.candidates.map((candidate) => [candidate.issue, candidate.action])).toEqual([[8, "owner"]]);
      expect(status.idle).toBe(false);
      expect(store.listLaneEvents()).toHaveLength(0);
    }
  });

  test("a truncated closing-PR page is unreadable, not an idle lane", async () => {
    // `issueStillNeedsWork` requires `pageInfo.hasNextPage === false`: a truncated page is an incomplete answer, so the
    // dispatcher refuses the step. A flag set only in the `catch` would miss this trigger — the reply parses fine, so
    // the read must keep "unknown" as its initial state rather than starting from "merged" (rfcclub/anima#801 review).
    const workId = stalled("execution time limit reached", 9);
    mkdirSync(store.getWork(workId)!.root, { recursive: true });
    for (const pageInfo of [{ hasNextPage: true }, { hasNextPage: undefined }]) {
      const gh = async (args: string[]) => {
        if (args[0] === "api" && args[1] === "graphql") {
          return JSON.stringify({ data: { repository: { issue: {
            closedByPullRequestsReferences: { nodes: [{ merged: false }], pageInfo } } } } });
        }
        return JSON.stringify(args.includes("orca:approved") ? [issue(9, "body", ["orca:approved"])] : []);
      };
      const status = await laneStatus({ store, repos: ["rfcclub/anima"], gh, work: pool });
      // The step stays the owner's, and the read makes no idle claim: nothing was proven about the issue.
      expect(status.candidates.map((candidate) => [candidate.issue, candidate.action])).toEqual([[9, "owner"]]);
      expect(status.idle).toBe(false);
      // No idle claim either: an unfinished answer proves nothing about the work behind the block.
      expect(store.listLaneEvents()).toHaveLength(0);
    }
  });

  test("the slot count uses the dispatcher's reviseStallMs, not the default", async () => {
    // A revising work whose last progress is older than `work.reviseStallMs` is idle by the dispatcher's own clock, so
    // the read must count the same way or it reports a busy lane the dispatch sees as idle (rfcclub/anima#801 review).
    const work = store.createWork({ repo: "rfcclub/anima", issue: 91, approvedDigest: issueDigest12("revising"),
      config: loadWorkConfig({ author: "worker" }) }).work;
    store.recordPullRequest(work.workId, { number: 91, head: "b".repeat(40), url: "https://example.test/pull/91" });
    store.setState(work.workId, "revising");
    store.appendEvent(work.workId, "revise-dispatched", { head: "b".repeat(40) });
    const { gh } = github([], []);
    const now = () => Date.parse(work.updatedAt) + 30 * 60_000;
    // Ten minutes: the revision stalled, so no slot is held.
    const short = await laneStatus({ store, repos: ["rfcclub/anima"], gh, now, reviseStallMs: 10 * 60_000 });
    expect(short.slots).toBe(0);
    // The two-hour default still counts it.
    const long = await laneStatus({ store, repos: ["rfcclub/anima"], gh, now });
    expect(long.slots).toBe(1);
  });

  test("a read given no author pool cannot prove a retry and offers only the owner's action", async () => {
    stalled("no progress in 3 revise rounds", 7);
    const { gh } = github([issue(7, "body", ["orca:approved"])], []);
    const status = await laneStatus({ store, repos: ["rfcclub/anima"], gh });
    expect(status.candidates.map((candidate) => [candidate.issue, candidate.action])).toEqual([[7, "owner"]]);
  });
});
