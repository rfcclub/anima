import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as pipeline from "../../src/mesh-jobs/pipeline";
import { issueDigest, type PipelineConfig } from "../../src/mesh-jobs/pipeline";
import type { MeshJobsWorkConfig } from "../../src/mesh-jobs/config";
import { intentRevision, ownerGrantLabelMarker } from "../../src/mesh-jobs/intent-quorum";
import { DEFAULT_PROVIDED_CAPS } from "../../src/work/lane";

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lane-label-"));
  path = join(dir, "pipeline.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function write(value: unknown): void {
  writeFileSync(path, JSON.stringify(value));
  chmodSync(path, 0o600);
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
  cloneUrl: "/work/{repo}",
};

const CONFIG: PipelineConfig = {
  repos: ["rfcclub/anima"], reviewRepos: ["rfcclub/anima"], intervalMs: 300_000,
  issueLabel: "orca:approved", intentLabel: "orca:intent", notBefore: 0,
  maxPerPoll: 3, maxIntentPerPoll: 2, maxReviewPerPoll: 3,
};

function issue(number: number, labels: string[]) {
  return { number, title: `issue ${number}`, body: "body", createdAt: "2026-11-01T00:00:00Z", labels: labels.map((name) => ({ name })) };
}

/** One issue as the `gh issue list` poll returns it. */
type ListedIssue = { number: number; title: string; body: string; labels: Array<{ name: string }> };

/** Run one dispatch poll against the given gh listing; returns the issue numbers that were enqueued and the gh calls. */
async function poll(config: PipelineConfig, listed: ListedIssue[]) {
  const enqueued: Array<Record<string, unknown>> = [];
  const calls: string[][] = [];
  await pipeline.dispatchApprovedIssues({
    config, work: WORK,
    store: { listWorks: () => [] },
    mesh: { enqueue: async (input) => { enqueued.push(input); return { id: `job-${enqueued.length}`, state: "queued", createdAt: Date.now() } as never; } },
    gh: async (args) => {
      calls.push(args);
      // The dispatcher re-reads one issue's labels right before the first enqueue (fail closed when unreadable).
      if (args[0] === "api" && /^repos\/.+\/issues\/\d+$/.test(args[1] ?? "")) {
        const number = Number(args[1]!.split("/").pop());
        return JSON.stringify((listed.find((entry) => entry.number === number)?.labels ?? []).map((label) => label.name));
      }
      // The approval label names no text, so it is evidence only with the workflow's per-revision record; the
      // installed workflow records the owner's own hand label as that grant (#780).
      if (args[0] === "api" && /\/issues\/\d+\/comments/.test(args[1] ?? "")) {
        const number = Number(/\/issues\/(\d+)\//.exec(args[1] ?? "")?.[1]);
        const found = listed.find((entry) => entry.number === number);
        return found ? JSON.stringify({
          id: 900 + number, user: { login: "github-actions[bot]" }, html_url: "u",
          body: `By hand.\n\n${ownerGrantLabelMarker(intentRevision(found.title, found.body))}`,
        }) : "";
      }
      return JSON.stringify(listed);
    },
    log: () => {},
    now: () => 1_000,
  });
  return { numbers: enqueued.map((job) => (job.target as { number: number }).number), calls };
}

describe("laneLabel config", () => {
  test("is absent from the parsed config when not set", () => {
    write({ repos: ["rfcclub/anima"], notBefore: "2026-11-01T20:00:00Z" });
    expect(loadOf().laneLabel).toBeUndefined();
  });

  test("a valid label is kept", () => {
    write({ repos: ["rfcclub/anima"], notBefore: "2026-11-01T20:00:00Z", laneLabel: "worklane" });
    expect(loadOf().laneLabel).toBe("worklane");
  });

  test("an empty, malformed or non-string laneLabel is refused like issueLabel", () => {
    for (const laneLabel of ["", "bad label", 7, null, true, ["worklane"]]) {
      write({ repos: ["rfcclub/anima"], notBefore: "2026-11-01T20:00:00Z", laneLabel });
      expect(errorOf(() => pipeline.loadPipelineConfig(path))).toBe("pipeline config: invalid laneLabel");
    }
  });

  function loadOf(): PipelineConfig {
    return pipeline.loadPipelineConfig(path)!;
  }
});

describe("dispatchApprovedIssues with laneLabel", () => {
  test("unset: an issue with only the approval label is dispatched and the listing is unchanged", async () => {
    const { numbers, calls } = await poll(CONFIG, [issue(7, ["orca:approved"])]);
    expect(numbers).toEqual([7]);
    // The listing also reads the title and the author: the approval decision is bound to the exact revision
    // (title+body) and excludes the intent's author (rfcclub/anima#780).
    expect(calls[0]).toEqual([
      "issue", "list", "--repo", "rfcclub/anima", "--state", "open", "--label", "orca:approved",
      "--json", "number,title,body,author,labels,createdAt", "--limit", "100",
    ]);
  });

  test("set: an issue with only the approval label is not dispatched", async () => {
    const { numbers } = await poll({ ...CONFIG, laneLabel: "worklane" }, [issue(7, ["orca:approved"])]);
    expect(numbers).toEqual([]);
  });

  test("set: an issue with only the lane label is not dispatched", async () => {
    const { numbers } = await poll({ ...CONFIG, laneLabel: "worklane" }, [issue(7, ["worklane"])]);
    expect(numbers).toEqual([]);
  });

  test("set: an issue with both labels is dispatched, and only the lane issue among a mix", async () => {
    const { numbers, calls } = await poll({ ...CONFIG, laneLabel: "worklane" },
      [issue(7, ["orca:approved", "worklane"]), issue(8, ["orca:approved"])]);
    expect(numbers).toEqual([7]);
    expect(calls[0]).toContain("worklane");
  });
});

describe("issueStillNeedsWork with laneLabel", () => {
  const BODY = "body";
  function graphql(labels: string[]) {
    return async () => JSON.stringify({ data: { repository: { issue: {
      state: "OPEN", body: BODY, labels: { nodes: labels.map((name) => ({ name })), pageInfo: { hasNextPage: false } },
      closedByPullRequestsReferences: { nodes: [], pageInfo: { hasNextPage: false } },
    } } } });
  }
  const check = (labels: string[], lane?: string) =>
    pipeline.issueStillNeedsWork(graphql(labels), "rfcclub/anima", 7, issueDigest(BODY), "orca:approved", lane);

  test("unset: the approval label alone is enough", async () => {
    expect(await check(["orca:approved"])).toBe(true);
  });

  test("set: the lane label is also required", async () => {
    expect(await check(["orca:approved"], "worklane")).toBe(false);
    expect(await check(["orca:approved", "worklane"], "worklane")).toBe(true);
  });
});
