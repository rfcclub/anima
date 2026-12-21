/**
 * work-provider-profiles (issue #740): named provider profiles, assignment at creation from an issue label,
 * per-profile concurrency and the recorded alternate switch after repeated `provider_error` sessions.
 *
 * Invented profile names only: no deployment, endpoint, account or quota is written here.
 */

import { test, expect, describe, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadWorkConfig, profileFor, profileNameFromLabels, type WorkProfiles } from "../../src/work/config";
import { WorkStore } from "../../src/work/store";
import { issueDigest12 } from "../../src/work/approval";
import { APPROVAL_LABEL } from "../../src/mesh-jobs/intent-quorum";
import { createWorkHandler } from "../../src/work/consumer";
import { legacyFallback } from "../../src/work/provider-fallback";
import { approvedSnapshot } from "../helpers/approved-issue";

const stores: Array<{ store: WorkStore; root: string }> = [];
function open(budget?: { defaultGrantMs: number; ceilingMs: number }): WorkStore {
  const root = mkdtempSync(join(tmpdir(), "provider-profiles-"));
  const s = WorkStore.open(":memory:", { rootBase: root, budget });
  stores.push({ store: s, root });
  return s;
}
afterEach(() => {
  for (const { store, root } of stores.splice(0)) { store.close(); rmSync(root, { recursive: true, force: true }); }
});

const PROFILES: WorkProfiles = {
  defaultProfile: "steady",
  profiles: {
    steady: { provider: "alpha", model: "alpha-1", caps: { maxStalledRounds: 3, maxIterationsPerSession: 5, sessionWallMs: 60_000 } },
    quick: { provider: "beta", model: "beta-2", maxConcurrentSessions: 1, alternate: "steady", alternateAfter: 2,
      caps: { maxStalledRounds: 5, maxIterationsPerSession: 7, sessionWallMs: 30_000 } },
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
    expect(wanted.caps.maxStalledRounds).toBe(5);
    expect(wanted.caps.sessionWallMs).toBe(30_000);
  });

  test("the label names a profile; anything else is no label", () => {
    expect(profileNameFromLabels(["orca:approved", "profile:quick"])).toBe("quick");
    expect(profileNameFromLabels(["orca:approved"])).toBeNull();
    expect(profileNameFromLabels([])).toBeNull();
    // A malformed profile: label is still a request, so profileFor refuses it and the work blocks.
    for (const bad of ["profile:Quick", "profile:cheap.v2", "profile:quick ", "profile:"]) {
      const name = profileNameFromLabels([bad]);
      expect(name).not.toBeNull();
      expect(() => profileFor(loadWorkConfig({ profiles: PROFILES }), name)).toThrow(/unknown work profile/);
    }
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
    expect(w.caps.maxStalledRounds).toBe(5);
    expect(s.listEvents(w.workId).filter((e) => e.kind === "profile-pinned")[0]!.detail).toMatchObject({ profile: "quick", source: "issue-label" });
  });

  test("a label naming no configured profile blocks creation with a named reason", () => {
    const s = open();
    expect(() => base(s, { profile: "nope" })).toThrow(/unknown work profile nope/);
    expect(s.listWorks()).toEqual([]);
  });

  test("a label naming an Object.prototype key is not a configured profile", () => {
    for (const name of ["constructor", "toString", "hasOwnProperty"]) {
      expect(() => profileFor(configWithProfiles(), name)).toThrow(/unknown work profile/);
    }
    // The configured lookup itself stays reachable for a real profile of the same spelling risk: names are
    // validated at load, so only own properties are ever accepted.
    expect(profileFor(configWithProfiles(), "quick").name).toBe("quick");
  });

  test("createWork with blockedReason never exposes a queued row", () => {
    const s = open();
    const w = s.createWork({
      repo: "example/repo", issue: 90, approvedDigest: "a".repeat(12), config: configWithProfiles(),
      blockedReason: "unknown profile label: profile:nonexistent",
    }).work;
    expect({ state: w.state, reason: w.blockedReason }).toEqual({
      state: "blocked", reason: "unknown profile label: profile:nonexistent",
    });
  });

  test("a work blocked for an unknown label is pinned to that profile's pair once it is configured", () => {
    const s = open();
    const w = s.createWork({
      repo: "example/repo", issue: 92, approvedDigest: "a".repeat(12), config: configWithProfiles(), profile: "later",
      blockedReason: "unknown profile label: profile:later",
    }).work;
    expect(w.profile).toBe("later");
    const profiles: WorkProfiles = { ...PROFILES, profiles: { ...PROFILES.profiles,
      later: { provider: "gamma", model: "gamma-3", caps: { maxStalledRounds: 4, maxIterationsPerSession: 6, sessionWallMs: 20_000 } } } };
    const pinned = profileFor({ ...configWithProfiles(), profiles }, "later");
    (s as unknown as { db: Database }).db.run("UPDATE works SET state = 'queued', blocked_reason = NULL WHERE work_id = ?", [w.workId]);
    const r = s.reserveSession(w.workId, { jobId: "j1", claimId: "c1" }, undefined, 0, "start-work",
      { profiles, repin: { provider: pinned.provider, model: pinned.model, caps: pinned.caps } });
    expect(r.ok).toBe(true);
    const after = s.getWork(w.workId)!;
    expect({ provider: after.provider, model: after.model }).toEqual({ provider: "gamma", model: "gamma-3" });
    expect(s.openSessionsOnProvider("gamma")).toBe(1);
  });

  test("an empty profile label blocks the work with the named reason instead of throwing", () => {
    const s = open();
    const w = s.createWork({
      repo: "example/repo", issue: 92, approvedDigest: "a".repeat(12), config: configWithProfiles(),
      profile: "", blockedReason: "unknown profile label: profile:",
    }).work;
    expect({ state: w.state, reason: w.blockedReason }).toEqual({ state: "blocked", reason: "unknown profile label: profile:" });
  });

  test("an unknown profile label leaves the work blocked with the named reason, not a generic failure", async () => {
    const store = open();
    const handler = createWorkHandler({
      store,
      executor: { ready: () => ({ ok: true as const }), async runSession() { throw new Error("unused"); } },
      github: {
        async issue() { return { title: "t", body: "approved intent", labels: ["profile:nonexistent"] }; },
        async pullRequest() { throw new Error("unused"); }, async diff() { throw new Error("unused"); }, async reviews() { return []; },
      } as never,
      heartbeatMs: 10_000, config: configWithProfiles(),
      collectEvidence: async () => ({ ok: false, reason: "unused" }),
    });
    const workId = "w0123456789." + issueDigest12("approved intent");
    const outcome = await handler.run({
      worker: "finn", claim: { id: "claim-1", jobId: "job-1" } as never,
      job: { id: "job-1", type: "start-work", target: { repo: "example/repo", kind: "issue", number: 1 }, workRef: workId } as never,
      jobs: { release: async () => ({}) } as never,
    });
    expect(outcome.kind).toBe("report");
    const work = store.listWorks()[0]!;
    expect({ state: work.state, reason: work.blockedReason }).toEqual({
      state: "blocked", reason: "unknown profile label: profile:nonexistent",
    });
    // The requested label is recorded, not the default, and no profile-pinned event claims a default pin.
    expect(work.profile).toBe("nonexistent");
    expect(store.listEvents(work.workId).some((e) => e.kind === "profile-pinned")).toBe(false);
  });

  test("with no profiles the stored row is exactly today's pair and carries no profile", () => {
    const s = open();
    const w = s.createWork({ repo: "example/repo", issue: 2, approvedDigest: "b".repeat(12), config: loadWorkConfig({}) }).work;
    expect(w.provider).toBe("agnes");
    expect(w.model).toBe("agnes-3.0-flash");
    expect(w.profile).toBeNull();
    expect(s.listEvents(w.workId).some((e) => e.kind === "profile-pinned")).toBe(false);
  });

  test("the placeholder name of a profile-less config is never the stored profile", () => {
    const config = loadWorkConfig({});
    // `profileFor` names the host-wide pair "default", but that name is a placeholder, never a configured profile:
    // it is never stored, so no code may compare `works.profile` against it.
    expect(profileFor(config).name).toBe("default");
    expect(Object.hasOwn(config.profiles ?? {}, "default")).toBe(false);
    const s = open();
    const w = s.createWork({ repo: "example/repo", issue: 3, approvedDigest: "c".repeat(12), config }).work;
    expect(w.profile).toBeNull();
    // the pair of such a work resolves the same way a legacy work's does, whether the profile is read as null or omitted
    expect(profileFor(config, w.profile ?? null)).toEqual(profileFor(config));
  });
});

describe("per-profile concurrency and the alternate switch", () => {
  test("open sessions per profile are derived from the session rows", () => {
    const s = open();
    const a = base(s, { issue: 10, profile: "quick" }).work;
    const b = base(s, { issue: 11, profile: "quick" }).work;
    const c = base(s, { issue: 12, profile: "steady" }).work;
    expect(s.openSessionsOnProfile("quick")).toBe(0);
    expect(s.reserveSession(a.workId, { jobId: "j1", claimId: "c1" }, undefined, 0, "start-work", { profiles: PROFILES }).ok).toBe(true);
    expect(s.openSessionsOnProfile("quick")).toBe(1);
    // a second work on the same profile is queued, not failed, and spends no session
    const refused = s.reserveSession(b.workId, { jobId: "j2", claimId: "c2" }, undefined, 0, "start-work", { profiles: PROFILES });
    expect(refused).toEqual({ ok: false, reason: "profile" });
    expect(s.getWork(b.workId)!.sessionsUsed).toBe(0);
    expect(s.getWork(b.workId)!.state).toBe("queued");
    // another profile is unaffected
    expect(s.reserveSession(c.workId, { jobId: "j3", claimId: "c3" }, undefined, 0, "start-work", { profiles: PROFILES }).ok).toBe(true);
  });

  test("the alternate switch is recorded with the reservation and the session runs on the alternate", () => {
    const s = open();
    const w = base(s, { issue: 20, profile: "quick" }).work;
    const r = s.reserveSession(w.workId, { jobId: "j1", claimId: "c1" }, undefined, 0, "start-work", {
      switchTo: { profile: "steady", provider: "alpha", model: "alpha-1", caps: profileFor(configWithProfiles(), "steady").caps,
        reason: "2 consecutive provider_error sessions" },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.session.profile).toBe("steady");
    expect(r.session.provider).toBe("alpha");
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
      // The claim-time approval gate reads the issue snapshot for evidence bound to the revision (rfcclub/anima#780).
      async issueState() { return approvedSnapshot("t", BODY, { labels: [over.label ?? "profile:quick", APPROVAL_LABEL] }); },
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
        // The claim-time approval gate reads the issue snapshot for evidence bound to the revision (rfcclub/anima#780).
        async issueState() { return approvedSnapshot("t", BODY, { labels: ["profile:quick", APPROVAL_LABEL] }); },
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
    expect(s.reserveSession(ids[0]!, { jobId: "j1", claimId: "c1" }, undefined, 0, "start-work", { profiles: PROFILES }).ok).toBe(true);
    for (const workId of ids.slice(1)) {
      expect(s.reserveSession(workId, { jobId: "j2", claimId: "c2" }, undefined, 0, "start-work", { profiles: PROFILES })).toEqual({ ok: false, reason: "profile" });
      expect(s.getWork(workId)!.sessionsUsed).toBe(0);
      expect(s.getWork(workId)!.state).toBe("queued");
    }
  });

  test("a switch target's own cap is enforced even when no profiles table is passed", () => {
    const s = open();
    const [a, b] = [51, 52].map((issue) => base(s, { issue, profile: "quick" }).work.workId);
    const switchTo = { profile: "quick", provider: "beta", model: "beta-2", reason: "test", caps: s.getWork(a!)!.caps, maxConcurrentSessions: 1 };
    expect(s.reserveSession(a!, { jobId: "j1", claimId: "c1" }, undefined, 0, "start-work", { switchTo }).ok).toBe(true);
    expect(s.reserveSession(b!, { jobId: "j2", claimId: "c2" }, undefined, 0, "start-work", { switchTo })).toEqual({ ok: false, reason: "profile" });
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

describe("review follow-ups (issue #740)", () => {
  test("a profile that sets only some caps keeps the host's caps for the rest", () => {
    const config = loadWorkConfig({
      caps: { sessionWallMs: 120_000, maxIterationsPerSession: 11 },
      profiles: { defaultProfile: "steady", profiles: { steady: { provider: "alpha", model: "alpha-1", caps: { maxStalledRounds: 6 } } } },
    });
    const wanted = profileFor(config);
    expect(wanted.caps.maxStalledRounds).toBe(6);
    expect(wanted.caps.sessionWallMs).toBe(120_000);
    expect(wanted.caps.maxIterationsPerSession).toBe(11);
    expect(wanted.caps.maxIterationsPerSession).toBe(config.caps.maxIterationsPerSession);
  });

  test("an unknown key in a profile's caps is refused", () => {
    expect(() => loadWorkConfig({ profiles: { defaultProfile: "steady", profiles: { steady: { provider: "alpha", model: "a", caps: { maxSessionsLeft: 1 } as never } } } }))
      .toThrow(/unknown work cap maxSessionsLeft/);
  });

  test("two profiles on one provider plan share its concurrency pool", () => {
    const s = open();
    const config = loadWorkConfig({
      providerCaps: { alpha: { maxConcurrentSessions: 1 } },
      profiles: { defaultProfile: "steady", profiles: {
        steady: { provider: "alpha", model: "alpha-1" },
        twin: { provider: "alpha", model: "alpha-2", alternate: "steady" },
        other: { provider: "gamma", model: "gamma-1" },
      } },
    });
    const mk = (issue: number, profile: string) => s.createWork({ repo: "example/repo", issue, approvedDigest: "c".repeat(12), config, profile }).work;
    const a = mk(50, "steady");
    const b = mk(51, "twin");
    const c = mk(52, "other");
    expect(s.reserveSession(a.workId, { jobId: "j1", claimId: "c1" }, undefined, 0, "start-work", { providerCaps: config.providerCaps }).ok).toBe(true);
    // the same provider plan, under another profile, waits without spending a session
    expect(s.reserveSession(b.workId, { jobId: "j2", claimId: "c2" }, undefined, 0, "start-work", { providerCaps: config.providerCaps }))
      .toEqual({ ok: false, reason: "provider" });
    expect(s.getWork(b.workId)!.sessionsUsed).toBe(0);
    expect(s.getWork(b.workId)!.state).toBe("queued");
    // an independent provider makes progress
    expect(s.reserveSession(c.workId, { jobId: "j3", claimId: "c3" }, undefined, 0, "start-work", { providerCaps: config.providerCaps }).ok).toBe(true);
  });

  test("a second claim cannot switch a work that already switched", () => {
    const s = open();
    const config = loadWorkConfig({
      profiles: { defaultProfile: "steady", profiles: {
        steady: { provider: "alpha", model: "alpha-1" },
        quick: { provider: "beta", model: "beta-2", alternate: "steady" },
      } },
    });
    const w = s.createWork({ repo: "example/repo", issue: 70, approvedDigest: "f".repeat(12), config, profile: "quick" }).work;
    const alt = { profile: "steady", provider: "alpha", model: "alpha-1", reason: "2 consecutive provider_error sessions",
      caps: s.getWork(w.workId)!.caps };
    // First claim switches and runs.
    const first = s.reserveSession(w.workId, { jobId: "j1", claimId: "c1" }, undefined, 0, "start-work", { switchTo: alt });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    s.closeSession(first.session.sessionId, { iterations: 1, execMs: 1, stopCause: "done" });
    // A stale second claim computed the same switch from a read taken before the first one: it must not add a
    // second profile-switch event, and it must not move the work back.
    const second = s.reserveSession(w.workId, { jobId: "j2", claimId: "c2" }, undefined, 0, "start-work", { switchTo: alt });
    expect(second.ok).toBe(true);
    expect(s.listEvents(w.workId).filter((e) => e.kind === "profile-switch")).toHaveLength(1);
    expect(s.getWork(w.workId)!.profile).toBe("steady");
  });

  test("an alternate that names a provider whose pool is full waits instead of switching", () => {
    const s = open();
    const config = loadWorkConfig({
      providerCaps: { alpha: { maxConcurrentSessions: 1 } },
      profiles: { defaultProfile: "steady", profiles: {
        steady: { provider: "alpha", model: "alpha-1" },
        quick: { provider: "beta", model: "beta-2", alternate: "steady" },
      } },
    });
    const busy = s.createWork({ repo: "example/repo", issue: 60, approvedDigest: "d".repeat(12), config }).work;
    const w = s.createWork({ repo: "example/repo", issue: 61, approvedDigest: "e".repeat(12), config, profile: "quick" }).work;
    expect(s.reserveSession(busy.workId, { jobId: "j1", claimId: "c1" }, undefined, 0, "start-work", { providerCaps: config.providerCaps }).ok).toBe(true);
    const refused = s.reserveSession(w.workId, { jobId: "j2", claimId: "c2" }, undefined, 0, "start-work", {
      switchTo: { profile: "steady", provider: "alpha", model: "alpha-1", caps: profileFor(config, "steady").caps,
        reason: "2 consecutive provider_error sessions" }, providerCaps: config.providerCaps,
    });
    expect(refused).toEqual({ ok: false, reason: "provider" });
    // nothing moved: the switch is recorded with the reservation, so a refused reservation never switches
    expect(s.getWork(w.workId)!.profile).toBe("quick");
    expect(s.listEvents(w.workId).some((e) => e.kind === "profile-switch")).toBe(false);
  });

  test("a provider pool cap is validated", () => {
    expect(() => loadWorkConfig({ providerCaps: { alpha: { maxConcurrentSessions: 0 } } })).toThrow(/maxConcurrentSessions/);
    expect(() => loadWorkConfig({ providerCaps: { alpha: { sessions: 1 } as never } })).toThrow(/unknown field work providerCaps.alpha.sessions/);
  });

  test("profile mode never uses the legacy per-turn fallback", () => {
    expect(legacyFallback({ fallback: { provider: "x", model: "y" } } as never)).toEqual({ provider: "x", model: "y" });
    expect(legacyFallback({ fallback: { provider: "x", model: "y" }, profiles: PROFILES } as never)).toBeUndefined();
  });

  test("a switch to an alternate updates the work's caps_json to the new profile's caps (issue #740)", () => {
    const s = open();
    const w = base(s, { issue: 20, profile: "quick" }).work;
    // quick has maxStalledRounds=5 and a 30 s session; steady has maxStalledRounds=3 and a 60 s session
    expect(w.caps.maxStalledRounds).toBe(5);
    expect(w.caps.sessionWallMs).toBe(30_000);
    // the consumer switches with the alternate's resolved caps; the store keeps them in the same transaction
    const steadyCaps = profileFor(configWithProfiles(), "steady").caps;
    const r = s.reserveSession(w.workId, { jobId: "j1", claimId: "c1" }, undefined, 0, "start-work", {
      switchTo: { profile: "steady", provider: "alpha", model: "alpha-1", caps: steadyCaps, reason: "2 consecutive provider_error sessions" },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const after = s.getWork(w.workId)!;
    expect(after.profile).toBe("steady");
    expect(after.caps.maxStalledRounds).toBe(3);
    expect(after.caps.sessionWallMs).toBe(60_000);
    expect(r.maxIterations).toBe(steadyCaps.maxIterationsPerSession);
  });

  test("legacy works wait for their pinned provider's pool, not the default profile's provider (issue #740)", async () => {
    const s = open();
    const body = "approved intent";
    const digest = issueDigest12(body);
    // profiles configured, but the legacy row was pinned before profiles existed: its pair is beta, on its own.
    const config = loadWorkConfig({
      providerCaps: { beta: { maxConcurrentSessions: 1 } },
      profiles: { defaultProfile: "steady", profiles: {
        steady: { provider: "alpha", model: "alpha-1" },
        quick: { provider: "beta", model: "beta-2" },
      } },
    });
    const legacyId = "w0000000001";
    s.createWork({ repo: "example/repo", issue: 70, approvedDigest: digest, config: loadWorkConfig({ provider: "beta", model: "beta-2" }), workId: legacyId });
    const other = s.createWork({ repo: "example/repo", issue: 71, approvedDigest: digest, config, profile: "quick", workId: "w0000000002" }).work;
    expect(s.reserveSession(other.workId, { jobId: "j1", claimId: "c1" }, undefined, 0, "start-work", { providerCaps: config.providerCaps }).ok).toBe(true);
    const started: string[] = [];
    let released = 0;
    const handler = createWorkHandler({
      store: s,
      executor: { ready: () => ({ ok: true as const }), async runSession(input: { work: { provider: string } }) {
        started.push(input.work.provider); return { stopCause: "max_reached" as const, iterations: 1, execMs: 1, cessation: "proven" as const };
      } },
      github: { async issue() { return { title: "t", body, labels: [] }; },
        // The claim-time approval gate reads the issue snapshot for evidence bound to the revision (rfcclub/anima#780).
        async issueState() { return approvedSnapshot("t", body); },
        async pullRequest() { throw new Error("unused"); },
        async diff() { throw new Error("unused"); }, async reviews() { return []; } } as never,
      heartbeatMs: 10_000, config,
      collectEvidence: async () => ({ ok: false, reason: "unused" }),
    });
    const outcome = await handler.run({
      worker: "finn", claim: { id: "claim-1", jobId: "job-1" } as never,
      job: { id: "job-1", type: "start-work", target: { repo: "example/repo", kind: "issue", number: 70 }, workRef: `${legacyId}.${digest}` } as never,
      jobs: { release: async () => { released += 1; return {}; } } as never,
    });
    // the legacy session would run on beta, whose one-request plan is taken: it stays queued, unfailed, unwritten
    expect(outcome).toEqual({ kind: "release" });
    expect(released).toBe(0); // runOne releases through its outcome, not the jobs port
    expect(started).toEqual([]);
    expect(s.getWork(legacyId)!.sessionsUsed).toBe(0);
    expect(s.getWork(legacyId)!.state).toBe("queued");
  });

  test("legacy works count against the default profile's concurrency cap (issue #740)", async () => {
    const s = open();
    const body = "approved intent";
    const digest = issueDigest12(body);
    const config = loadWorkConfig({
      profiles: { defaultProfile: "steady", profiles: {
        steady: { provider: "alpha", model: "alpha-1", maxConcurrentSessions: 1 },
      } },
    });
    const legacyId = "w0000000003";
    s.createWork({ repo: "example/repo", issue: 72, approvedDigest: digest, config: loadWorkConfig({ provider: "alpha", model: "alpha-1" }), workId: legacyId });
    const busy = s.createWork({ repo: "example/repo", issue: 73, approvedDigest: digest, config, workId: "w0000000004" }).work;
    expect(s.reserveSession(busy.workId, { jobId: "j1", claimId: "c1" }, undefined, 0, "start-work", { profiles: config.profiles }).ok).toBe(true);
    const started: string[] = [];
    const handler = createWorkHandler({
      store: s,
      executor: { ready: () => ({ ok: true as const }), async runSession(input: { work: { provider: string } }) {
        started.push(input.work.provider); return { stopCause: "max_reached" as const, iterations: 1, execMs: 1, cessation: "proven" as const };
      } },
      github: { async issue() { return { title: "t", body, labels: [] }; },
        // The claim-time approval gate reads the issue snapshot for evidence bound to the revision (rfcclub/anima#780).
        async issueState() { return approvedSnapshot("t", body); },
        async pullRequest() { throw new Error("unused"); },
        async diff() { throw new Error("unused"); }, async reviews() { return []; } } as never,
      heartbeatMs: 10_000, config,
      collectEvidence: async () => ({ ok: false, reason: "unused" }),
    });
    const outcome = await handler.run({
      worker: "finn", claim: { id: "claim-1", jobId: "job-1" } as never,
      job: { id: "job-1", type: "start-work", target: { repo: "example/repo", kind: "issue", number: 72 }, workRef: `${legacyId}.${digest}` } as never,
      jobs: { release: async () => ({}) } as never,
    });
    expect(outcome).toEqual({ kind: "release" });
    expect(started).toEqual([]);
    expect(s.getWork(legacyId)!.sessionsUsed).toBe(0);
  });

  test("a label read that was unavailable is retried before the default is pinned", async () => {
    const store = open();
    let lookup = 0;
    const handler = createWorkHandler({
      store,
      executor: { ready: () => ({ ok: true as const }), async runSession() { return { stopCause: "max_reached" as const, iterations: 1, execMs: 1, cessation: "proven" as const }; } },
      github: {
        async issue() {
          if (lookup++ === 0) throw new Error("gh issue view exited 1: HTTP 502 Bad Gateway");
          return { title: "t", body: "approved intent", labels: ["profile:quick"] };
        },
        async pullRequest() { throw new Error("unused"); }, async diff() { throw new Error("unused"); }, async reviews() { return []; },
      } as never,
      heartbeatMs: 10_000, config: configWithProfiles(),
      collectEvidence: async () => ({ ok: false, reason: "unused" }),
    });
    const workId = "w0123456789." + issueDigest12("approved intent");
    const run = () => handler.run({
      worker: "finn", claim: { id: "claim-1", jobId: "job-1" } as never,
      job: { id: "job-1", type: "start-work", target: { repo: "example/repo", kind: "issue", number: 1 }, workRef: workId } as never,
      jobs: { release: async () => ({}) } as never,
    });
    // the unreadable label is never guessed: no row is pinned to the default, the claim goes back
    expect(await run()).toEqual({ kind: "release" });
    expect(store.listWorks().filter((w) => w.state !== "blocked")).toEqual([]);
    await run();
    const pinned = store.listWorks()[0]!;
    expect({ profile: pinned.profile, provider: pinned.provider, model: pinned.model }).toEqual({ profile: "quick", provider: "beta", model: "beta-2" });
    expect(store.listEvents(pinned.workId).find((e) => e.kind === "profile-pinned")!.detail).toMatchObject({ profile: "quick", source: "issue-label" });
  });

  test("a deleted issue blocks the work at creation, never as a queued row", async () => {
    const store = open();
    const handler = createWorkHandler({
      store,
      executor: { ready: () => ({ ok: true as const }), async runSession() { throw new Error("unused"); } },
      github: {
        async issue() { throw new Error("gh issue view exited 1: could not resolve to an issue or pull request with the number 1"); },
        async pullRequest() { throw new Error("unused"); }, async diff() { throw new Error("unused"); }, async reviews() { return []; },
      } as never,
      heartbeatMs: 10_000, config: configWithProfiles(),
      collectEvidence: async () => ({ ok: false, reason: "unused" }),
    });
    const workId = "w0123456789." + issueDigest12("approved intent");
    await handler.run({
      worker: "finn", claim: { id: "claim-1", jobId: "job-1" } as never,
      job: { id: "job-1", type: "start-work", target: { repo: "example/repo", kind: "issue", number: 1 }, workRef: workId } as never,
      jobs: { release: async () => ({}) } as never,
    });
    const work = store.listWorks()[0]!;
    expect({ state: work.state, reason: work.blockedReason }).toEqual({ state: "blocked", reason: "issue no longer exists" });
  });

  test("with no profiles configured a profile label is ignored instead of blocking the work", async () => {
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
        async issue() { return { title: "t", body: "approved intent", labels: ["profile:quick"] }; },
        // The claim-time approval gate reads the issue snapshot for evidence bound to the revision (rfcclub/anima#780).
        async issueState() { return approvedSnapshot("t", "approved intent", { labels: ["profile:quick", APPROVAL_LABEL] }); },
        async pullRequest() { throw new Error("unused"); }, async diff() { throw new Error("unused"); }, async reviews() { return []; },
      } as never,
      heartbeatMs: 10_000, config: loadWorkConfig({}),
      collectEvidence: async () => ({ ok: false, reason: "unused" }),
    });
    const workId = "w0123456789." + issueDigest12("approved intent");
    await handler.run({
      worker: "finn", claim: { id: "claim-1", jobId: "job-1" } as never,
      job: { id: "job-1", type: "start-work", target: { repo: "example/repo", kind: "issue", number: 1 }, workRef: workId } as never,
      jobs: { release: async () => ({}) } as never,
    });
    const work = store.listWorks()[0]!;
    expect(work.profile).toBeNull();
    expect(work.state).not.toBe("blocked");
    expect(started).toHaveLength(1);
  });
});


test("a provider switch takes a slot and the same agent budget in one reservation", () => {
  const store = open({ defaultGrantMs: 1000, ceilingMs: 1000 });
  const config = loadWorkConfig({
    profiles: PROFILES,
    providerCaps: { alpha: { maxConcurrentSessions: 1 } },
  });
  const admission = { profiles: config.profiles, providerCaps: config.providerCaps };
  const mk = (issue: number, author: string, profile: string) => store.createWork({
    repo: "example/repo", issue, approvedDigest: "a".repeat(12), config: { ...config, author }, profile,
  }).work;
  const work = mk(100, "author", "quick");
  const other = mk(101, "other", "steady");
  const reserve = (id: string, name: string, options: Parameters<WorkStore["reserveSession"]>[5] = admission) =>
    store.reserveSession(id, { jobId: name, claimId: name }, undefined, 50, "start-work", options);
  const first = reserve(work.workId, "first");
  const busy = reserve(other.workId, "busy");
  if (!first.ok || !busy.ok) throw new Error("fixture could not reserve sessions");
  store.closeSession(first.session.sessionId, { iterations: 1, execMs: 700, stopCause: "provider_error" });
  const alternate = profileFor(config, "steady");
  const switched = { ...admission, switchTo: { profile: alternate.name, provider: alternate.provider,
    model: alternate.model, caps: alternate.caps, reason: "fixture provider error" } };
  expect(reserve(work.workId, "wait", switched)).toEqual({ ok: false, reason: "provider" });
  expect(store.getWork(work.workId)).toMatchObject({ profile: "quick", sessionsUsed: 1 });
  expect(store.agentBudget("author")).toMatchObject({ grantedMs: 1000, spentMs: 700, heldMs: 0, remainingMs: 300 });
  expect(store.listBudgetRequests("author")).toEqual([]);
  store.closeSession(busy.session.sessionId, { iterations: 1, execMs: 1, stopCause: "done" });
  expect(reserve(work.workId, "resumed", switched)).toMatchObject({ ok: true, deadlineMs: 300,
    session: { profile: "steady", provider: "alpha", graceMs: 0, heldMs: 300 } });
  expect(store.agentBudget("author")).toMatchObject({ grantedMs: 1000, spentMs: 700, heldMs: 300, remainingMs: 0, exhausted: false });
  expect(store.listEvents(work.workId).filter(e => e.kind === "profile-switch")).toHaveLength(1);
});

test("an open session from before the profile columns is backfilled from its work on upgrade", () => {
  const root = mkdtempSync(join(tmpdir(), "provider-profiles-upgrade-"));
  const path = join(root, "work.db");
  try {
    const first = WorkStore.open(path, { rootBase: root });
    const work = base(first, { issue: 90, profile: "quick" }).work;
    expect(first.reserveSession(work.workId, { jobId: "j1", claimId: "c1" }, undefined, 0, "start-work", { profiles: PROFILES }).ok).toBe(true);
    first.close();
    // Simulate a row written before the migration: both columns NULL.
    const raw = new Database(path);
    raw.run("UPDATE work_sessions SET profile = NULL, provider = NULL");
    raw.close();
    const upgraded = WorkStore.open(path, { rootBase: root });
    expect(upgraded.openSessionsOnProfile("quick")).toBe(1);
    expect(upgraded.openSessionsOnProvider("beta")).toBe(1);
    upgraded.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an open session of a legacy work counts against the default profile", () => {
  const root = mkdtempSync(join(tmpdir(), "provider-profiles-legacy-"));
  const path = join(root, "work.db");
  try {
    const first = WorkStore.open(path, { rootBase: root });
    const work = base(first, { issue: 91 }).work;
    expect(first.reserveSession(work.workId, { jobId: "j1", claimId: "c1" }, undefined, 0, "start-work", { profiles: PROFILES }).ok).toBe(true);
    first.close();
    const raw = new Database(path);
    raw.run("UPDATE work_sessions SET profile = NULL, provider = NULL; UPDATE works SET profile = NULL");
    raw.close();
    const upgraded = WorkStore.open(path, { rootBase: root });
    // the default profile counts the legacy session, because the session ran on the default profile's provider
    expect(upgraded.openSessionsOnProfile("steady", PROFILES)).toBe(1);
    // a profile that is not the default never counts a legacy session, whatever provider it ran on
    expect(upgraded.openSessionsOnProfile("quick", PROFILES)).toBe(0);
    // the default is read from the profiles map, never from the caller: reinterpreting another profile as "default"
    // cannot make a legacy session count against it
    expect(upgraded.openSessionsOnProfile("quick",
      { defaultProfile: "quick", profiles: PROFILES.profiles })).toBe(0);
    upgraded.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
