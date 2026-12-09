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
    expect(calls[4]).toEqual([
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
});
