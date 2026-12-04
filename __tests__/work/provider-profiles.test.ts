/**
 * work-provider-profiles (issue #740): named provider profiles, assignment at creation from an issue label,
 * per-profile concurrency and the recorded alternate switch after repeated `provider_error` sessions.
 *
 * Invented profile names only: no deployment, endpoint, account or quota is written here.
 */

import { test, expect, describe, afterEach } from "bun:test";
import { loadWorkConfig, profileFor, profileNameFromLabels, type WorkProfiles } from "../../src/work/config";
import { WorkStore } from "../../src/work/store";
import { issueDigest12 } from "../../src/work/approval";
import { createWorkHandler } from "../../src/work/consumer";
import { createWorkHandler } from "../../src/work/consumer";

const stores: WorkStore[] = [];
function open(): WorkStore {
  const s = WorkStore.open(":memory:");
  stores.push(s);
  return s;
}
afterEach(() => {
  while (stores.length) stores.pop()!.close();
});

const PROFILES: WorkProfiles = {
  defaultProfile: "steady",
  profiles: {
    steady: { provider: "alpha", model: "alpha-1", caps: { maxSessions: 3, maxContinuations: 2, maxIterationsPerSession: 5, sessionWallMs: 60_000, workWallMs: 180_000 } },
    quick: { provider: "beta", model: "beta-2", maxConcurrentSessions: 1, alternate: "steady", alternateAfter: 2,
      caps: { maxSessions: 5, maxContinuations: 2, maxIterationsPerSession: 7, sessionWallMs: 30_000, workWallMs: 90_000 } },
  },
};

const configWithProfiles = () => loadWorkConfig({ profiles: PROFILES });
const base = (s: WorkStore, over: Record<string, unknown> = {}) =>
  s.createWork({ repo: "example/repo", issue: 1, approvedDigest: "a".repeat(12), config: configWithProfiles(), ...over });

describe("profile configuration", () => {
  test("no profiles configured keeps today's single pair as the only profile", () => {
    const config = loadWorkConfig({});
    expect(profileFor(config)).toMatchObject({ provider: config.provider, model: config.model, caps: config.caps });
    // a label cannot name a profile when none exist
    expect(() => profileFor(config, "quick")).toThrow(/unknown work profile quick/);
  });

  test("a profile names its own provider, model and caps", () => {
    const wanted = profileFor(configWithProfiles(), "quick");
    expect(wanted).toMatchObject({ name: "quick", provider: "beta", model: "beta-2", maxConcurrentSessions: 1 });
    expect(wanted.caps.maxSessions).toBe(5);
    expect(wanted.caps.sessionWallMs).toBe(30_000);
  });

  test("the label names a profile; anything else is no label", () => {
    expect(profileNameFromLabels(["orca:approved", "profile:quick"])).toBe("quick");
    expect(profileNameFromLabels(["orca:approved"])).toBeNull();
    expect(profileNameFromLabels([])).toBeNull();
  });

  test("an alternate that is not a configured profile and an unknown default are refused", () => {
    expect(() => loadWorkConfig({ profiles: { defaultProfile: "steady", profiles: { ...PROFILES.profiles, quick: { ...PROFILES.profiles.quick!, alternate: "gone" } } } }))
      .toThrow(/alternate gone is not a configured profile/);
    expect(() => loadWorkConfig({ profiles: { defaultProfile: "gone", profiles: PROFILES.profiles } }))
      .toThrow(/defaultProfile gone is not a configured profile/);
  });

  test("a profile never carries a key, token or endpoint", () => {
    expect(() => loadWorkConfig({ profiles: { defaultProfile: "steady", profiles: { steady: { provider: "alpha", model: "a", apiKey: "x" } as never } } }))
      .toThrow(/unknown field work profile steady.apiKey/);
    expect(() => loadWorkConfig({ profiles: { defaultProfile: "steady", profiles: { steady: { provider: "alpha", model: "a", baseUrl: "https://x" } as never } } }))
      .toThrow(/unknown field work profile steady.baseUrl/);
  });
});

describe("assignment at creation", () => {
  test("with no label the work is pinned to the default profile", () => {
    const s = open();
    const w = base(s).work;
    expect(w.profile).toBe("steady");
    expect(w.provider).toBe("alpha");
    expect(w.model).toBe("alpha-1");
    expect(s.listEvents(w.workId).filter((e) => e.kind === "profile-pinned")[0]!.detail).toMatchObject({ profile: "steady", source: "default" });
  });

  test("a label naming a configured profile pins that profile's pair, not the default", () => {
    const s = open();
    const w = base(s, { profile: "quick" }).work;
    expect(w.profile).toBe("quick");
    expect(w.provider).toBe("beta");
    expect(w.model).toBe("beta-2");
    expect(w.caps.maxSessions).toBe(5);
    expect(s.listEvents(w.workId).filter((e) => e.kind === "profile-pinned")[0]!.detail).toMatchObject({ profile: "quick", source: "issue-label" });
  });

  test("a label naming no configured profile blocks creation with a named reason", () => {
    const s = open();
    expect(() => base(s, { profile: "nope" })).toThrow(/unknown work profile nope/);
    expect(s.listWorks()).toEqual([]);
  });

  test("with no profiles the stored row is exactly today's pair and carries no profile", () => {
    const s = open();
    const w = s.createWork({ repo: "example/repo", issue: 2, approvedDigest: "b".repeat(12), config: loadWorkConfig({}) }).work;
    expect(w.provider).toBe("agnes");
    expect(w.model).toBe("agnes-3.0-flash");
    expect(w.profile).toBeNull();
    expect(s.listEvents(w.workId).some((e) => e.kind === "profile-pinned")).toBe(false);
  });
});

describe("per-profile concurrency and the alternate switch", () => {
  test("open sessions per profile are derived from the session rows", () => {
    const s = open();
    const a = base(s, { issue: 10, profile: "quick" }).work;
    const b = base(s, { issue: 11, profile: "quick" }).work;
    const c = base(s, { issue: 12, profile: "steady" }).work;
    expect(s.openSessionsOnProfile("quick")).toBe(0);
    expect(s.reserveSession(a.workId, { jobId: "j1", claimId: "c1" }, undefined, 0, undefined, 1).ok).toBe(true);
    expect(s.openSessionsOnProfile("quick")).toBe(1);
    // a second work on the same profile is queued, not failed, and spends no session
    const refused = s.reserveSession(b.workId, { jobId: "j2", claimId: "c2" }, undefined, 0, undefined, 1);
    expect(refused).toEqual({ ok: false, reason: "profile" });
    expect(s.getWork(b.workId)!.sessionsUsed).toBe(0);
    expect(s.getWork(b.workId)!.state).toBe("queued");
    // another profile is unaffected
    expect(s.reserveSession(c.workId, { jobId: "j3", claimId: "c3" }, undefined, 0, undefined, 1).ok).toBe(true);
  });

  test("the alternate switch is recorded with the reservation and the session runs on the alternate", () => {
    const s = open();
    const w = base(s, { issue: 20, profile: "quick" }).work;
    const r = s.reserveSession(w.workId, { jobId: "j1", claimId: "c1" }, undefined, 0,
      { profile: "steady", provider: "alpha", model: "alpha-1", reason: "2 consecutive provider_error sessions" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.session.profile).toBe("steady");
    expect(r.session.model ?? "").toBe("");
    const after = s.getWork(w.workId)!;
    expect(after.profile).toBe("steady");
    expect(after.provider).toBe("alpha");
    expect(after.model).toBe("alpha-1");
    const event = s.listEvents(w.workId).find((e) => e.kind === "profile-switch")!;
    expect(event.detail).toMatchObject({ from: "quick", to: "steady", provider: "alpha", model: "alpha-1" });
    expect(s.listSessions(w.workId)[0]!.profile).toBe("steady");
  });

  test("trailing provider_error sessions are counted back from the latest session", () => {
    const s = open();
    const w = base(s, { issue: 30, profile: "quick" }).work;
    const first = s.reserveSession(w.workId, { jobId: "j1", claimId: "c1" });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    s.closeSession(first.session.sessionId, { iterations: 1, execMs: 1, stopCause: "provider_error" });
    expect(s.trailingStopCause(w.workId, "provider_error")).toBe(1);
    const second = s.reserveSession(w.workId, { jobId: "j2", claimId: "c2" });
    if (!second.ok) throw new Error("second reservation refused");
    s.closeSession(second.session.sessionId, { iterations: 1, execMs: 1, stopCause: "provider_error" });
    expect(s.trailingStopCause(w.workId, "provider_error")).toBe(2);
    // any other stop cause breaks the run
    const third = s.reserveSession(w.workId, { jobId: "j3", claimId: "c3" });
    if (!third.ok) throw new Error("third reservation refused");
    s.closeSession(third.session.sessionId, { iterations: 1, execMs: 1, stopCause: "done" });
    expect(s.trailingStopCause(w.workId, "provider_error")).toBe(0);
  });
});
describe("the handler runs the pinned profile", () => {
  const BODY = "approved intent";
  const digest = issueDigest12(BODY);
  const workRef = "w0123456789." + digest;

  function harness(over: { label?: string } = {}) {
    const store = open();
    const started: Array<{ issue: number; provider: string; model: string; profile: string | null }> = [];
    const results: string[] = [];
    const executor = {
      ready: () => ({ ok: true as const }),
      async runSession(input: { work: { issue: number; provider: string; model: string; profile: string | null } }) {
        started.push({ issue: input.work.issue, provider: input.work.provider, model: input.work.model, profile: input.work.profile });
        return { stopCause: (results.shift() ?? "max_reached") as never, iterations: 1, execMs: 1, cessation: "proven" as const };
      },
    };
    const github = {
      async issue() { return { title: "t", body: BODY, labels: [over.label ?? "profile:quick"] }; },
      async pullRequest() { throw new Error("unused"); },
      async diff() { throw new Error("unused"); },
      async reviews() { return []; },
    };
    const handler = createWorkHandler({
      store, executor, github: github as never, heartbeatMs: 10_000, config: configWithProfiles(),
      collectEvidence: async () => ({ ok: false, reason: "unused" }),
    });
    const job = { id: "job-1", type: "start-work" as const, target: { repo: "example/repo", kind: "issue" as const, number: 1 }, workRef };
    const run = () => handler.run({
      worker: "finn", claim: { id: `claim-${started.length}`, jobId: "job-1" } as never,
      job: job as never, jobs: { release: async () => ({}) } as never,
    });
    return { store, started, results, run };
  }

  test("an issue labelled for the second profile records that pair and the first session calls it", async () => {
    // a label of the form profile:<name>; the harness uses the name as the "issue" field to keep the call simple
    const store = open();
    const started: Array<{ provider: string; model: string; profile: string | null }> = [];
    const handler = createWorkHandler({
      store,
      executor: {
        ready: () => ({ ok: true as const }),
        async runSession(input: { work: { provider: string; model: string; profile: string | null } }) {
          started.push({ provider: input.work.provider, model: input.work.model, profile: input.work.profile });
          return { stopCause: "max_reached" as const, iterations: 1, execMs: 1, cessation: "proven" as const };
        },
      },
      github: {
        async issue() { return { title: "t", body: BODY, labels: ["profile:quick"] }; },
        async pullRequest() { throw new Error("unused"); },
        async diff() { throw new Error("unused"); },
        async reviews() { return []; },
      } as never,
      heartbeatMs: 10_000, config: configWithProfiles(),
      collectEvidence: async () => ({ ok: false, reason: "unused" }),
    });
    await handler.run({
      worker: "finn", claim: { id: "claim-1", jobId: "job-1" } as never,
      job: { id: "job-1", type: "start-work", target: { repo: "example/repo", kind: "issue", number: 1 }, workRef: workRef } as never,
      jobs: { release: async () => ({}) } as never,
    });
    const work = store.listWorks()[0]!;
    expect({ profile: work.profile, provider: work.provider, model: work.model }).toEqual({ profile: "quick", provider: "beta", model: "beta-2" });
    expect(started).toEqual([{ provider: "beta", model: "beta-2", profile: "quick" }]);
  });

  test("three works on a profile capped at one run one at a time and the rest stay queued without a session", async () => {
    const s = open();
    const ids = [41, 42, 43].map((issue) => base(s, { issue, profile: "quick" }).work.workId);
    expect(s.reserveSession(ids[0]!, { jobId: "j1", claimId: "c1" }, undefined, 0, undefined, 1).ok).toBe(true);
    for (const workId of ids.slice(1)) {
      expect(s.reserveSession(workId, { jobId: "j2", claimId: "c2" }, undefined, 0, undefined, 1)).toEqual({ ok: false, reason: "profile" });
      expect(s.getWork(workId)!.sessionsUsed).toBe(0);
      expect(s.getWork(workId)!.state).toBe("queued");
    }
  });

  test("after N consecutive provider_error sessions the handler reserves the next session on the alternate", async () => {
    const h = harness();
    // session 1 and 2 fail with provider_error; session 3 must run on the alternate
    h.results.push("provider_error", "provider_error", "max_reached");
    await h.run();
    const workId = h.store.listWorks()[0]!.workId;
    await h.run();
    await h.run();
    expect(h.started.map((s) => s.provider)).toEqual(["beta", "beta", "alpha"]);
    const work = h.store.getWork(workId)!;
    expect(work.profile).toBe("steady");
    const event = h.store.listEvents(workId).find((e) => e.kind === "profile-switch")!;
    expect(event.detail).toMatchObject({ from: "quick", to: "steady" });
  });

  test("another stop cause never switches, even after repeated sessions", async () => {
    const h = harness();
    h.results.push("deadline", "deadline", "deadline", "deadline", "deadline");
    await h.run();
    await h.run();
    await h.run();
    const workId = h.store.listWorks()[0]!.workId;
    expect(h.store.getWork(workId)!.profile).toBe("quick");
    expect(h.started.every((s) => s.provider === "beta")).toBe(true);
    expect(h.store.listEvents(workId).some((e) => e.kind === "profile-switch")).toBe(false);
  });
});
