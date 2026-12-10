import { describe, expect, test } from "bun:test";
import {
  CLAIM_LABEL_DESCRIPTION,
  DEFAULT_STALE_CLAIM_MS,
  claimLabelFor,
  findClaimedLabels,
  hasForeignClaimLabel,
  parseClaimedAgent,
} from "../../src/work/approval";
import { createGhIssueClaimPort } from "../../src/work/issue-claims";

const NOW = Date.parse("2026-12-09T12:00:00.000Z");
const OLD = "2026-12-07T00:00:00.000Z";
const RECENT = "2026-12-09T10:00:00.000Z";

function staleGraphQlResponse(overrides: {
  errors?: unknown;
  labels?: string[];
  labelsHasNextPage?: boolean;
  comments?: Array<{ body: string; createdAt: string; updatedAt?: string }>;
  timeline?: Array<Record<string, unknown>>;
  closingPrs?: Array<Record<string, unknown>>;
  closingPrsHasNextPage?: boolean;
} = {}): string {
  return JSON.stringify({
    ...(overrides.errors ? { errors: overrides.errors } : {}),
    data: {
      repository: {
        issue: {
          labels: {
            nodes: (overrides.labels ?? ["orca:approved", "claimed:other"]).map((name) => ({ name })),
            pageInfo: { hasNextPage: overrides.labelsHasNextPage ?? false },
          },
          comments: {
            nodes: (overrides.comments ?? []).map((c) => ({
              body: c.body,
              createdAt: c.createdAt,
              updatedAt: c.updatedAt ?? c.createdAt,
            })),
          },
          timelineItems: {
            nodes: overrides.timeline ?? [
              { __typename: "LabeledEvent", createdAt: OLD, label: { name: "claimed:other" } },
            ],
          },
          closedByPullRequestsReferences: {
            nodes: overrides.closingPrs ?? [],
            pageInfo: { hasNextPage: overrides.closingPrsHasNextPage ?? false },
          },
        },
      },
    },
  });
}

describe("approval claim helpers", () => {
  test("claimLabelFor and parseClaimedAgent normalize agent names", () => {
    expect(claimLabelFor("Finn")).toBe("claimed:finn");
    expect(claimLabelFor("  aurora ")).toBe("claimed:aurora");
    expect(parseClaimedAgent("claimed:finn")).toBe("finn");
    expect(parseClaimedAgent("Claimed:Aurora")).toBe("aurora");
    expect(parseClaimedAgent("claimed:")).toBeNull();
    expect(parseClaimedAgent("claimed:   ")).toBeNull();
    expect(parseClaimedAgent("orca:approved")).toBeNull();
    expect(parseClaimedAgent(null)).toBeNull();
  });

  test("findClaimedLabels and hasForeignClaimLabel handle strings and label objects", () => {
    const mixed = ["orca:approved", { name: "claimed:finn" }, { name: "claimed:cleo" }, { name: "claimed:" }];
    expect(findClaimedLabels(mixed)).toEqual(["claimed:finn", "claimed:cleo"]);
    expect(hasForeignClaimLabel(["orca:approved", "claimed:finn"], "finn")).toBe(false);
    expect(hasForeignClaimLabel(["orca:approved", "Claimed:FINN"], "finn")).toBe(false);
    expect(hasForeignClaimLabel(["orca:approved", "claimed:cleo"], "finn")).toBe(true);
    expect(hasForeignClaimLabel(["orca:approved", "claimed:finn"], undefined)).toBe(true);
    expect(hasForeignClaimLabel(["orca:approved"], undefined)).toBe(false);
  });
});

describe("createGhIssueClaimPort.claimIssue", () => {
  test("creates label with description on first use, adds it to issue, and posts one claim comment", async () => {
    const calls: string[][] = [];
    const port = createGhIssueClaimPort(async (args) => {
      calls.push(args);
      if (args[0] === "api" && args[1] === "repos/rfcclub/anima/issues/42") {
        return JSON.stringify(["orca:approved"]);
      }
      if (args[0] === "api" && args[1]?.includes("/comments?per_page=100")) {
        return "";
      }
      return "{}";
    });

    const result = await port.claimIssue({
      repo: "rfcclub/anima",
      issue: 42,
      author: "finn",
      branch: "work/42-wabc1234ef0",
      now: NOW,
    });

    expect(result).toEqual({ claimed: true, label: "claimed:finn" });
    expect(calls[1]).toEqual([
      "api", "-X", "POST", "repos/rfcclub/anima/labels",
      "-f", "name=claimed:finn",
      "-f", `description=${CLAIM_LABEL_DESCRIPTION}`,
      "-f", "color=ededed",
    ]);
    expect(calls[2]).toEqual([
      "api", "-X", "POST", "repos/rfcclub/anima/issues/42/labels",
      "-f", "labels[]=claimed:finn",
    ]);
    expect(calls[3]).toEqual(["api", "repos/rfcclub/anima/issues/42", "--jq", "[.labels[].name]"]);
    expect(calls[5]).toEqual([
      "api", "-X", "POST", "repos/rfcclub/anima/issues/42/comments",
      "-f", "body=Claimed by finn at 2026-12-09T12:00:00.000Z (intended branch: work/42-wabc1234ef0).",
    ]);
  });

  test("ignores already_exists (422) when creating repo label", async () => {
    const calls: string[][] = [];
    const port = createGhIssueClaimPort(async (args) => {
      calls.push(args);
      if (args[0] === "api" && args[1] === "repos/rfcclub/anima/issues/42") return JSON.stringify(["orca:approved"]);
      if (args[0] === "api" && args[1] === "-X" && args[3] === "repos/rfcclub/anima/labels") {
        throw new Error("gh api exited 1: HTTP 422 already_exists");
      }
      if (args[1]?.includes("/comments?per_page=100")) return "";
      return "{}";
    });

    const result = await port.claimIssue({
      repo: "rfcclub/anima", issue: 42, author: "finn", branch: "work/42-w1", now: NOW,
    });
    expect(result).toEqual({ claimed: true, label: "claimed:finn" });
    expect(calls.some((c) => c[3] === "repos/rfcclub/anima/issues/42/labels")).toBe(true);
  });

  test("is idempotent when own label and matching comment already exist", async () => {
    const calls: string[][] = [];
    const port = createGhIssueClaimPort(async (args) => {
      calls.push(args);
      if (args[0] === "api" && args[1] === "repos/rfcclub/anima/issues/42") {
        return JSON.stringify(["orca:approved", "claimed:finn"]);
      }
      if (args[1]?.includes("/comments?per_page=100")) {
        return JSON.stringify({ body: "Claimed by finn at 2026-12-09T11:00:00.000Z (intended branch: work/42-w1)." });
      }
      return "{}";
    });

    const result = await port.claimIssue({
      repo: "rfcclub/anima", issue: 42, author: "finn", branch: "work/42-w1", now: NOW,
    });
    expect(result).toEqual({ claimed: true, label: "claimed:finn" });
    expect(calls.some((c) => c.includes("POST"))).toBe(false);
  });

  test("refuses to claim over a foreign claimed:* label without writing", async () => {
    const calls: string[][] = [];
    const port = createGhIssueClaimPort(async (args) => {
      calls.push(args);
      return JSON.stringify(["orca:approved", "claimed:cleo"]);
    });

    const result = await port.claimIssue({
      repo: "rfcclub/anima", issue: 42, author: "finn", branch: "work/42-w1", now: NOW,
    });
    expect(result).toEqual({ claimed: false, label: "claimed:finn", foreignClaim: "claimed:cleo" });
    expect(calls).toHaveLength(1);
  });

  test("serializes overlapping local claimIssue calls for the same issue so only one wins", async () => {
    const labels = ["orca:approved"];
    const port = createGhIssueClaimPort(async (args) => {
      if (args[0] === "api" && args[1] === "repos/rfcclub/anima/issues/42") {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return JSON.stringify([...labels]);
      }
      if (args[0] === "api" && args[1] === "-X" && args[2] === "POST" && args[3] === "repos/rfcclub/anima/issues/42/labels") {
        const added = args[5]?.replace(/^labels\[\]=/, "");
        if (added && !labels.includes(added)) labels.push(added);
        return "{}";
      }
      if (args[1]?.includes("/comments?per_page=100")) return "";
      return "{}";
    });

    const [first, second] = await Promise.all([
      port.claimIssue({ repo: "rfcclub/anima", issue: 42, author: "alpha", branch: "work/42-a", now: NOW }),
      port.claimIssue({ repo: "rfcclub/anima", issue: 42, author: "beta", branch: "work/42-b", now: NOW }),
    ]);

    expect(first).toEqual({ claimed: true, label: "claimed:alpha" });
    expect(second).toEqual({ claimed: false, label: "claimed:beta", foreignClaim: "claimed:alpha" });
    expect(labels).toEqual(["orca:approved", "claimed:alpha"]);
  });

  test("breaks concurrent external claim races using earliest labeled event and removes only loser label", async () => {
    const labels = ["orca:approved"];
    const events: Array<{ event: string; id: number; created_at: string; label: { name: string } }> = [];
    const deleted: string[] = [];
    let reads = 0;
    let releaseReadBarrier!: () => void;
    const bothRead = new Promise<void>((resolve) => { releaseReadBarrier = resolve; });
    let adds = 0;
    let releaseAddBarrier!: () => void;
    const bothAdded = new Promise<void>((resolve) => { releaseAddBarrier = resolve; });

    const sharedGh = async (args: string[]) => {
      if (args[0] === "api" && args[1] === "repos/rfcclub/anima/issues/42") {
        reads += 1;
        if (reads <= 2) {
          if (reads === 2) releaseReadBarrier();
          await bothRead;
          return JSON.stringify(["orca:approved"]);
        }
        return JSON.stringify([...labels]);
      }
      if (args[0] === "api" && args[1] === "-X" && args[2] === "POST" && args[3] === "repos/rfcclub/anima/issues/42/labels") {
        const added = args[5]!.replace(/^labels\[\]=/, "");
        labels.push(added);
        // Make "claimed:zoe" have the earlier event even though it sorts lexicographically after "claimed:amy".
        const isZoe = added === "claimed:zoe";
        events.push({
          event: "labeled",
          id: isZoe ? 10 : 20,
          created_at: isZoe ? "2026-12-09T12:00:00.000Z" : "2026-12-09T12:00:01.000Z",
          label: { name: added },
        });
        adds += 1;
        if (adds === 2) releaseAddBarrier();
        await bothAdded;
        return "{}";
      }
      if (args[0] === "api" && args[1] === "repos/rfcclub/anima/issues/42/events?per_page=100") {
        return JSON.stringify(events);
      }
      if (args[0] === "api" && args[1] === "-X" && args[2] === "DELETE") {
        const removed = decodeURIComponent(args[3]!.split("/labels/")[1]!);
        deleted.push(removed);
        const idx = labels.indexOf(removed);
        if (idx >= 0) labels.splice(idx, 1);
        return "{}";
      }
      if (args[1]?.includes("/comments?per_page=100")) return "";
      return "{}";
    };

    const portAmy = createGhIssueClaimPort(sharedGh);
    const portZoe = createGhIssueClaimPort(sharedGh);
    const [amy, zoe] = await Promise.all([
      portAmy.claimIssue({ repo: "rfcclub/anima", issue: 42, author: "amy", branch: "work/42-amy", now: NOW }),
      portZoe.claimIssue({ repo: "rfcclub/anima", issue: 42, author: "zoe", branch: "work/42-zoe", now: NOW }),
    ]);

    expect(zoe).toEqual({ claimed: true, label: "claimed:zoe" });
    expect(amy).toEqual({ claimed: false, label: "claimed:amy", foreignClaim: "claimed:zoe" });
    expect(deleted).toEqual(["claimed:amy"]);
    expect(labels).toEqual(["orca:approved", "claimed:zoe"]);
  });

  test("falls back to lexicographical tie-break when events API is unavailable", async () => {
    const labels = ["orca:approved", "claimed:alpha", "claimed:beta"];
    const deleted: string[] = [];
    let firstRead = true;
    const port = createGhIssueClaimPort(async (args) => {
      if (args[0] === "api" && args[1] === "repos/rfcclub/anima/issues/42") {
        if (firstRead) {
          firstRead = false;
          return JSON.stringify(["orca:approved"]);
        }
        return JSON.stringify([...labels]);
      }
      if (args[0] === "api" && args[1] === "repos/rfcclub/anima/issues/42/events?per_page=100") {
        throw new Error("HTTP 500 events unavailable");
      }
      if (args[0] === "api" && args[1] === "-X" && args[2] === "DELETE") {
        deleted.push(decodeURIComponent(args[3]!.split("/labels/")[1]!));
        return "{}";
      }
      return "{}";
    });

    const result = await port.claimIssue({ repo: "rfcclub/anima", issue: 42, author: "beta", branch: "work/42-b", now: NOW });
    expect(result).toEqual({ claimed: false, label: "claimed:beta", foreignClaim: "claimed:alpha" });
    expect(deleted).toEqual(["claimed:beta"]);
  });

  test("keeps confirmed label ownership when posting the claim comment fails", async () => {
    const deleted: string[] = [];
    const port = createGhIssueClaimPort(async (args) => {
      if (args[0] === "api" && args[1] === "repos/rfcclub/anima/issues/42") {
        return JSON.stringify(["orca:approved"]);
      }
      if (args[1]?.includes("/comments?per_page=100")) return "";
      if (args[0] === "api" && args[1] === "-X" && args[3] === "repos/rfcclub/anima/issues/42/comments") {
        throw new Error("HTTP 503 comment write failed");
      }
      if (args[0] === "api" && args[1] === "-X" && args[2] === "DELETE") {
        deleted.push(args[3]!);
      }
      return "{}";
    });

    const result = await port.claimIssue({ repo: "rfcclub/anima", issue: 42, author: "finn", branch: "work/42-w1", now: NOW });
    expect(result.claimed).toBe(true);
    expect(result.label).toBe("claimed:finn");
    expect(result.commentError).toContain("HTTP 503");
    expect(deleted).toHaveLength(0);
  });
});

describe("createGhIssueClaimPort.releaseIssueClaim", () => {
  test("removes only own claimed:<author> label and ignores 404", async () => {
    const calls: string[][] = [];
    const port = createGhIssueClaimPort(async (args) => {
      calls.push(args);
      throw new Error("gh api exited 1: HTTP 404 Not Found");
    });

    await port.releaseIssueClaim({ repo: "rfcclub/anima", issue: 42, author: "Finn" });
    expect(calls).toEqual([
      ["api", "-X", "DELETE", "repos/rfcclub/anima/issues/42/labels/claimed%3Afinn"],
    ]);
  });

  test("posts optional comment after removing own claim label", async () => {
    const calls: string[][] = [];
    const port = createGhIssueClaimPort(async (args) => {
      calls.push(args);
      return "{}";
    });

    await port.releaseIssueClaim({ repo: "rfcclub/anima", issue: 42, author: "finn", comment: "Giving up." });
    expect(calls).toEqual([
      ["api", "-X", "DELETE", "repos/rfcclub/anima/issues/42/labels/claimed%3Afinn"],
      ["api", "-X", "POST", "repos/rfcclub/anima/issues/42/comments", "-f", "body=Giving up."],
    ]);
  });
});

describe("createGhIssueClaimPort.releaseStaleClaimIfIdle", () => {
  test("releases stale idle claim after staleClaimMs and posts explanatory comment", async () => {
    const calls: string[][] = [];
    const port = createGhIssueClaimPort(async (args) => {
      calls.push(args);
      if (args[1] === "graphql") return staleGraphQlResponse();
      return "{}";
    });

    const result = await port.releaseStaleClaimIfIdle({
      repo: "rfcclub/anima",
      issue: 42,
      claimedLabel: "claimed:other",
      staleClaimMs: DEFAULT_STALE_CLAIM_MS,
      now: NOW,
    });

    expect(result.released).toBe(true);
    expect(calls[1]).toEqual(["api", "-X", "DELETE", "repos/rfcclub/anima/issues/42/labels/claimed%3Aother"]);
    expect(calls[2]).toEqual([
      "api", "-X", "POST", "repos/rfcclub/anima/issues/42/comments",
      "-f", "body=Releasing stale claim `claimed:other` after 24h with no pull request or commit activity.",
    ]);
  });

  test("preserves claim that is younger than staleClaimMs", async () => {
    const calls: string[][] = [];
    const port = createGhIssueClaimPort(async (args) => {
      calls.push(args);
      return staleGraphQlResponse({
        timeline: [{ __typename: "LabeledEvent", createdAt: RECENT, label: { name: "claimed:other" } }],
      });
    });

    const result = await port.releaseStaleClaimIfIdle({
      repo: "rfcclub/anima", issue: 42, claimedLabel: "claimed:other", staleClaimMs: DEFAULT_STALE_CLAIM_MS, now: NOW,
    });
    expect(result).toEqual({ released: false, reason: "claim is not stale" });
    expect(calls).toHaveLength(1);
  });

  test("preserves claim when a linked or closing PR is still open", async () => {
    const calls: string[][] = [];
    const port = createGhIssueClaimPort(async (args) => {
      calls.push(args);
      return staleGraphQlResponse({
        timeline: [
          { __typename: "LabeledEvent", createdAt: OLD, label: { name: "claimed:other" } },
          {
            __typename: "CrossReferencedEvent",
            createdAt: OLD,
            source: { __typename: "PullRequest", number: 99, state: "OPEN", createdAt: OLD, updatedAt: OLD, commits: { nodes: [] } },
          },
        ],
      });
    });

    const result = await port.releaseStaleClaimIfIdle({
      repo: "rfcclub/anima", issue: 42, claimedLabel: "claimed:other", staleClaimMs: DEFAULT_STALE_CLAIM_MS, now: NOW,
    });
    expect(result).toEqual({ released: false, reason: "open pull request exists" });
    expect(calls).toHaveLength(1);
  });

  test("preserves claim when a linked PR has recent commit activity within staleClaimMs", async () => {
    const calls: string[][] = [];
    const port = createGhIssueClaimPort(async (args) => {
      calls.push(args);
      return staleGraphQlResponse({
        closingPrs: [{
          number: 99,
          state: "CLOSED",
          createdAt: OLD,
          updatedAt: OLD,
          commits: { nodes: [{ commit: { committedDate: RECENT, authoredDate: OLD } }] },
        }],
      });
    });

    const result = await port.releaseStaleClaimIfIdle({
      repo: "rfcclub/anima", issue: 42, claimedLabel: "claimed:other", staleClaimMs: DEFAULT_STALE_CLAIM_MS, now: NOW,
    });
    expect(result).toEqual({ released: false, reason: "recent pull request or commit activity" });
    expect(calls).toHaveLength(1);
  });

  test("fails closed when GraphQL response is unreadable, truncated, or lacks claim timestamp", async () => {
    const cases: Array<() => Promise<string>> = [
      async () => { throw new Error("gh api failed"); },
      async () => staleGraphQlResponse({ errors: [{ message: "boom" }] }),
      async () => staleGraphQlResponse({ labelsHasNextPage: true }),
      async () => staleGraphQlResponse({ closingPrsHasNextPage: true }),
      async () => staleGraphQlResponse({ timeline: [] }),
    ];

    for (const gh of cases) {
      const port = createGhIssueClaimPort(gh);
      const result = await port.releaseStaleClaimIfIdle({
        repo: "rfcclub/anima", issue: 42, claimedLabel: "claimed:other", staleClaimMs: DEFAULT_STALE_CLAIM_MS, now: NOW,
      });
      expect(result.released).toBe(false);
    }
  });

  test("preserves no-PR claim when intended branch has recent commit activity", async () => {
    const calls: string[][] = [];
    const port = createGhIssueClaimPort(async (args) => {
      calls.push(args);
      if (args[1] === "graphql") {
        return staleGraphQlResponse({
          comments: [{
            body: "Claimed by other at 2026-12-07T00:00:00.000Z (intended branch: other/42-feature).",
            createdAt: OLD,
          }],
        });
      }
      if (args[1] === "repos/rfcclub/anima/branches/other%2F42-feature") {
        return JSON.stringify({
          commit: { commit: { committer: { date: RECENT }, author: { date: OLD } } },
        });
      }
      return "{}";
    });

    const result = await port.releaseStaleClaimIfIdle({
      repo: "rfcclub/anima", issue: 42, claimedLabel: "claimed:other", staleClaimMs: DEFAULT_STALE_CLAIM_MS, now: NOW,
    });
    expect(result).toEqual({ released: false, reason: "recent pull request or commit activity" });
    expect(calls.some((c) => c.includes("DELETE"))).toBe(false);
  });

  test("fails closed when intended branch activity cannot be verified, and releases when branch is 404", async () => {
    const comment = {
      body: "Claimed by other at 2026-12-07T00:00:00.000Z (intended branch: other/42-feature).",
      createdAt: OLD,
    };

    const failClosedPort = createGhIssueClaimPort(async (args) => {
      if (args[1] === "graphql") return staleGraphQlResponse({ comments: [comment] });
      if (args[1] === "repos/rfcclub/anima/branches/other%2F42-feature") {
        throw new Error("HTTP 502 Bad Gateway");
      }
      return "{}";
    });
    const failed = await failClosedPort.releaseStaleClaimIfIdle({
      repo: "rfcclub/anima", issue: 42, claimedLabel: "claimed:other", staleClaimMs: DEFAULT_STALE_CLAIM_MS, now: NOW,
    });
    expect(failed).toEqual({ released: false, reason: "branch activity unreadable" });

    const calls: string[][] = [];
    const missingBranchPort = createGhIssueClaimPort(async (args) => {
      calls.push(args);
      if (args[1] === "graphql") return staleGraphQlResponse({ comments: [comment] });
      if (args[1] === "repos/rfcclub/anima/branches/other%2F42-feature") {
        throw new Error("gh api exited 1: HTTP 404 Branch not found");
      }
      return "{}";
    });
    const released = await missingBranchPort.releaseStaleClaimIfIdle({
      repo: "rfcclub/anima", issue: 42, claimedLabel: "claimed:other", staleClaimMs: DEFAULT_STALE_CLAIM_MS, now: NOW,
    });
    expect(released.released).toBe(true);
    expect(calls.some((c) => c[2] === "DELETE")).toBe(true);
  });
});
