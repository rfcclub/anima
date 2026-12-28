import { beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import type { ToolPolicy } from "../../src/config/types";
import { _resetGithubTokenCache, handleGithubTool, type GithubDeps } from "../../src/tools/github-app";
import { applyGithubProfileEnv, applySessionProfile, deniedGithubAction, githubActionsFor, parseGithubSessionProfile, type SessionProfile } from "../../src/tools/github-actions";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

interface Call { method: string; url: string }
let calls: Call[];
let logLines: Array<Record<string, unknown>>;
let routes: Array<{ m: string; re: RegExp; status: number; json: unknown }>;

const route = (m: string, re: RegExp, json: unknown, status = 200) => routes.unshift({ m, re, status, json });

function deps(): Partial<GithubDeps> {
  return {
    fetch: (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push({ method, url });
      const hit = routes.find((r) => r.m === method && r.re.test(url));
      if (!hit) return new Response("{}", { status: 404 });
      return new Response(JSON.stringify(hit.json), { status: hit.status });
    }) as unknown as typeof fetch,
    readKeyPem: () => PEM,
    runGit: async () => ({ code: 0, out: "" }),
    now: () => 1_800_000_000_000,
    appendLog: (line) => logLines.push(JSON.parse(line) as Record<string, unknown>),
  };
}

/** The policy of a session profile, as the CLI and the job consumer build it. */
const sessionPolicy = (profile: SessionProfile, tools = ["anima_github", "read"]): ToolPolicy =>
  applySessionProfile({ allowedTools: tools, allowedRoots: ["/work"] }, profile);

const run = (profile: SessionProfile, args: Record<string, unknown>) =>
  handleGithubTool(args, { agentName: "finn", policy: sessionPolicy(profile), cwd: "/work/repo", deps: deps() });

/** A refused call must fail closed: an error, an audit line, and no GitHub request at all. */
async function runRefused(profile: SessionProfile, args: Record<string, unknown>, action: string): Promise<string> {
  const out = await run(profile, args);
  expect(out).toStartWith("Error:");
  expect(out).toContain("not allowed in this session");
  expect(logLines.at(-1)).toMatchObject({ agent: "finn", action, ok: false, reason: "action-not-allowed" });
  expect(calls).toHaveLength(0);
  return out;
}

beforeEach(() => {
  _resetGithubTokenCache();
  calls = [];
  logLines = [];
  routes = [];
  route("GET", /\/repos\/rfcclub\/anima\/installation$/, { id: 111 });
  route("POST", /\/app\/installations\/111\/access_tokens$/, { token: "t", expires_at: new Date(1_800_003_600_000).toISOString() });
  route("GET", /\/repos\/rfcclub\/anima\/issues\/\d+\/comments/, []);
});

describe("the per-profile GitHub action allowlist (#280)", () => {
  test("a review session may post a review and read the threads", () => {
    expect(githubActionsFor("review")).toEqual(["review", "review_threads"]);
  });

  test("an intent-review session may approve an intent or comment on its issue", () => {
    expect(githubActionsFor("intent-review")).toEqual(["issue_comment", "approve_intent"]);
  });

  test("a work or revision session has no GitHub tool at all", () => {
    expect(githubActionsFor("work")).toEqual([]);
    expect(githubActionsFor("revise")).toEqual([]);
    for (const profile of ["work", "revise"] as const) {
      expect(sessionPolicy(profile).allowedTools).not.toContain("anima_github");
      // Even a room configured with the tool loses it: the publish tool is a work session's only write path.
      expect(sessionPolicy(profile, ["bash", "read", "publish", "anima_github"]).allowedTools).toEqual(["bash", "read", "publish"]);
    }
  });

  test("the environment names a profile; anything else grants nothing", () => {
    expect(parseGithubSessionProfile("intent-review")).toBe("intent-review");
    expect(parseGithubSessionProfile("review")).toBe("review");
    expect(parseGithubSessionProfile("")).toBeNull();
    expect(parseGithubSessionProfile(undefined)).toBeNull();
    // An unknown value must never fall back to a wider default.
    expect(parseGithubSessionProfile("intent-review ")).toBeNull();
    expect(parseGithubSessionProfile("admin")).toBeNull();
  });

  test("an unset or empty environment variable leaves the policy untouched", () => {
    const policy: ToolPolicy = { allowedTools: ["anima_github", "read"], allowedRoots: ["/work"] };
    expect(applyGithubProfileEnv(policy, undefined)).toBe(policy);
    expect(applyGithubProfileEnv(policy, "")).toBe(policy);
  });

  test("a named profile applies that profile's allowlist", () => {
    const policy: ToolPolicy = { allowedTools: ["anima_github", "read"], allowedRoots: ["/work"] };
    expect(applyGithubProfileEnv(policy, "review").allowedGithubActions).toEqual(["review", "review_threads"]);
    expect(applyGithubProfileEnv(policy, "intent-review").allowedGithubActions).toEqual(["issue_comment", "approve_intent"]);
  });

  test("an unrecognized value fails closed instead of granting every action", () => {
    // A typo such as `intent_review` must never leave the session unrestricted.
    const granted: ToolPolicy = { allowedTools: ["anima_github", "read"], allowedRoots: ["/work"] };
    const typo = applyGithubProfileEnv(granted, "intent_review");
    expect(typo.allowedGithubActions).toEqual([]);
    expect(typo.allowedTools).toEqual(["read"]);
    for (const action of ["review", "issue_comment", "push", "approve_intent"]) {
      expect(deniedGithubAction(typo, action)).toBe(true);
    }
    // Even without an allowedTools list — which means "whatever the caller offers" — every action is denied.
    const unlisted = applyGithubProfileEnv({ allowedRoots: ["/work"] }, "admin");
    expect(unlisted.allowedTools).toBeUndefined();
    expect(unlisted.allowedGithubActions).toEqual([]);
    expect(deniedGithubAction(unlisted, "push")).toBe(true);
  });

  test("the allowlist only narrows: it never adds anima_github to a room that did not grant it", () => {
    const ungranted = sessionPolicy("review", ["read"]);
    expect(ungranted.allowedTools).toEqual(["read"]);
    expect(ungranted.allowedGithubActions).toBeUndefined();
    // A granted tool still carries its profile's allowlist.
    expect(deniedGithubAction(sessionPolicy("review"), "approve_intent")).toBe(true);
    expect(deniedGithubAction(sessionPolicy("review"), "review")).toBe(false);
    // A policy without an allowlist is a host-side call path, not a model's session.
    expect(deniedGithubAction({ allowedTools: ["anima_github"], allowedRoots: [] }, "push")).toBe(false);
    expect(deniedGithubAction(null, "push")).toBe(false);
  });
});

describe("the review profile fail-closed (review Turn allowed / forbidden)", () => {
  test("the granted action is posted exactly as before", async () => {
    route("GET", /\/pulls\/5$/, { user: { login: "bruno-gotako[bot]" } });
    route("POST", /\/pulls\/5\/reviews$/, { id: 1 });
    const out = await run("review", { action: "review", repo: "rfcclub/anima", pr: 5, event: "APPROVE", body: "ok" });
    expect(out).toContain("ok");
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/reviews"))).toBe(true);
  });

  test("reading the review threads is granted", async () => {
    route("POST", /\/graphql$/, {
      data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } },
    });
    const out = await run("review", { action: "review_threads", repo: "rfcclub/anima", pr: 5 });
    expect(out).not.toStartWith("Error:");
    expect(calls.length).toBeGreaterThan(0);
  });

  test("approving an intent is refused, and the refusal is logged", async () => {
    const out = await runRefused("review", { action: "approve_intent", repo: "rfcclub/anima", issue: 56 }, "approve_intent");
    expect(out).toContain("approve_intent");
  });

  test("every mutating action outside the allowlist is refused before any network call", async () => {
    for (const args of [
      { action: "issue_create", title: "t", body: "b" },
      { action: "issue_comment", issue: 7, body: "b" },
      { action: "pr_create", title: "t", body: "b", head: "feature/x" },
      { action: "pr_edit", pr: 5, body: "b" },
      { action: "push", branch: "feature/x", dir: "/work/repo" },
      { action: "review_reply", pr: 5, comment: 1, body: "b" },
      { action: "review_resolve", pr: 5, thread: "t" },
      { action: "approve_intent", issue: 7 },
    ]) {
      await runRefused("review", { repo: "rfcclub/anima", ...args }, String(args.action));
    }
  });
});

describe("the intent-review profile fail-closed (allowed / forbidden)", () => {
  test("approving an intent is granted", async () => {
    route("GET", /\/issues\/56$/, { user: { login: "example-author" } });
    // The box is the workflow's own comment: a lookalike posted by anyone else is not evidence (#780).
    route("GET", /\/issues\/56\/comments/, [{ id: 42, user: { login: "github-actions[bot]" }, body: "<!-- orca-approve -->\n- [ ] Approve" }]);
    // The reviewer records its own decision in its own comment, so GitHub attributes the vote to this App (#780);
    // the workflow's shared box is display only and is never edited by an agent.
    route("POST", /\/issues\/56\/comments$/, { id: 43 }, 201);
    const out = await run("intent-review", { action: "approve_intent", repo: "rfcclub/anima", issue: 56 });
    expect(out).toContain("ok");
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/issues/56/comments"))).toBe(true);
  });

  test("commenting on the issue is granted", async () => {
    route("POST", /\/issues\/56\/comments$/, { id: 1 }, 201);
    const out = await run("intent-review", { action: "issue_comment", repo: "rfcclub/anima", issue: 56, body: "needs a measurable criterion" });
    expect(out).toContain("ok");
  });

  test("posting a review is refused, and the refusal is logged", async () => {
    await runRefused("intent-review", { action: "review", repo: "rfcclub/anima", pr: 5, event: "APPROVE", body: "ok" }, "review");
  });

  test("every other action, including push and issue_create, is refused before any network call", async () => {
    for (const args of [
      { action: "issue_create", title: "t", body: "b" },
      { action: "pr_create", title: "t", body: "b", head: "feature/x" },
      { action: "pr_edit", pr: 5, body: "b" },
      { action: "push", branch: "feature/x", dir: "/work/repo" },
      { action: "review_threads", pr: 5 },
    ]) {
      await runRefused("intent-review", { repo: "rfcclub/anima", ...args }, String(args.action));
    }
  });
});
