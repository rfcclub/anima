import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMeshJobsConfig } from "../../src/mesh-jobs/config";

const CAP = "cap-SECRET-0123456789";
let dir: string;
let path: string;

function write(value: unknown, mode = 0o600): void {
  writeFileSync(path, JSON.stringify(value));
  chmodSync(path, mode);
}

function valid(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    gatewayUrl: "http://127.0.0.1:1526",
    workers: [{ agent: "jade" }],
    ...overrides,
  };
}

function errorOf(fn: () => unknown): string {
  try { fn(); } catch (error) { return error instanceof Error ? error.message : String(error); }
  throw new Error("expected a throw");
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mesh-jobs-config-"));
  path = join(dir, "mesh-jobs.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("loadMeshJobsConfig", () => {
  describe("work progress guard", () => {
    const work = (extra: Record<string, unknown> = {}) => valid({
      workers: [{ agent: "finn" }],
      work: {
        enabled: true, author: "finn", authorActor: "finn-bot", authorMeshId: "finn@host",
        enqueuer: "bruno", base: "master",
        reviewers: [{ agent: "cleo", meshId: "cleo@host", login: "cleo-bot" }], ...extra,
      },
    });

    test("enforcement defaults off and accepts explicitly enabled polling paths", () => {
      write(work());
      expect((loadMeshJobsConfig(path)!.work as any).progressGuardEnforce).toBe(false);
      write(work({ progressGuardEnforce: true, progressPollingReadPaths: ["ci/status.txt"] }));
      expect(loadMeshJobsConfig(path)!.work).toMatchObject({ progressGuardEnforce: true, progressPollingReadPaths: ["ci/status.txt"] });
    });

    test("explicit CI polling commands are preserved exactly", () => {
      write(work({ progressGuardEnforce: true, progressPollingCommands: ["gh pr checks 123"] }));
      expect(loadMeshJobsConfig(path)!.work).toMatchObject({
        progressGuardEnforce: true, progressPollingCommands: ["gh pr checks 123"],
      });
    });

    test("review-budget-config: snapshot budget has a validated operator setting", () => {
      write(work());
      expect((loadMeshJobsConfig(path)!.work as any).progressObservationBudgetMs).toBe(1_000);
      for (const budget of [0, 5_000]) {
        write(work({ progressObservationBudgetMs: budget }));
        expect((loadMeshJobsConfig(path)!.work as any).progressObservationBudgetMs).toBe(budget);
      }
      for (const budget of [-1, 1.5, 3_600_001, "5000"]) {
        write(work({ progressObservationBudgetMs: budget }));
        expect(() => loadMeshJobsConfig(path)).toThrow(/progressObservationBudgetMs/);
      }
    });

    test("invalid enforcement and polling paths are rejected", () => {
      for (const extra of [
        { progressGuardEnforce: "true" },
        { progressPollingReadPaths: ["../secret"] },
        { progressPollingReadPaths: ["/absolute"] },
        { progressPollingReadPaths: ["file\nname"] },
        { progressPollingCommands: ["gh pr checks\nrm -rf ."] },
        { progressPollingCommands: [""] },
      ]) {
        write(work(extra));
        expect(() => loadMeshJobsConfig(path)).toThrow(/work\.progress/);
      }
    });
  });
  test("no config file → null", () => {
    expect(loadMeshJobsConfig(path)).toBeNull();
  });

  test("config readable by others → throws, without the capability", () => {
    write(valid(), 0o644);
    const message = errorOf(() => loadMeshJobsConfig(path));
    expect(message).toContain("mesh jobs config must be mode 0600");
    expect(message).not.toContain(CAP);
  });

  test("invalid config → throws naming the field", () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [valid({ gatewayUrl: "http://10.0.0.5:1526" }), "gatewayUrl"],
      [valid({ intervalMs: 500 }), "intervalMs"],
      [valid({ workers: [] }), "workers"],
      [valid({ workers: [{ agent: "../x" }] }), "agent"],
    ];
    for (const [value, field] of cases) {
      write(value);
      expect(errorOf(() => loadMeshJobsConfig(path))).toContain(field);
    }
  });

  // AJ-16: the worker follows the agent's mesh enrollment, so a static
  // address or capability is a leftover from the role-address era.
  test("a worker with an address or a capability → throws asking to remove it, without the value", () => {
    for (const worker of [{ agent: "finn", address: "finn@anima" }, { agent: "finn", capability: CAP }, { agent: "finn", address: "finn@anima", capability: CAP }]) {
      write(valid({ workers: [worker] }));
      const message = errorOf(() => loadMeshJobsConfig(path));
      expect(message).toContain("remove");
      expect(message).not.toContain(CAP);
      expect(message).not.toContain("finn@anima");
    }
  });

  test("valid config → defaults and the worker's agent", () => {
    write(valid());
    const config = loadMeshJobsConfig(path)!;
    expect(config.gatewayUrl).toBe("http://127.0.0.1:1526");
    expect(config.intervalMs).toBe(60_000);
    expect(config.heartbeatMs).toBe(60_000);
    expect(config.turnTimeoutMs).toBe(600_000);
    expect(config.workers).toEqual([{ agent: "jade" }]);
  });

  test("WM-1/WM-2 a worker may name a review provider and model; without them it loads as before", () => {
    write(valid({ workers: [
      { agent: "finn", provider: "hypercharm", model: "prism" },
      { agent: "jade" },
    ] }));
    const config = loadMeshJobsConfig(path)!;
    expect(config.workers[0]).toEqual({ agent: "finn", provider: "hypercharm", model: "prism" });
    expect(config.workers[1]).toEqual({ agent: "jade" });
  });

  test("WM-3 a half pair or a non-string value is rejected without the value", () => {
    for (const extra of [{ provider: "hypercharm" }, { model: "prism" }, { provider: "", model: "prism" }, { provider: "hypercharm", model: 7 }]) {
      write(valid({ workers: [{ agent: "finn", ...extra }] }));
      const message = errorOf(() => loadMeshJobsConfig(path));
      expect(message).toMatch(/^mesh jobs worker 0: invalid (provider|model)$/);
      expect(message).not.toMatch(/hypercharm|prism/);
    }
  });

  describe("work.budget", () => {
    const work = (extra: Record<string, unknown> = {}) => valid({
      workers: [{ agent: "finn" }],
      work: {
        enabled: true, author: "finn", authorActor: "finn-gotako[bot]", authorMeshId: "finn@anima", enqueuer: "finn",
        base: "master", reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]" }], ...extra,
      },
    });

    test("absent means the defaults, and a partial grant is kept", () => {
      write(work());
      expect(loadMeshJobsConfig(path)!.work!.budget).toBeUndefined();
      write(work({ budget: { autoGrantMax: 4, defaultGrantMs: 7_200_000, ceilingMs: 7_200_000 } }));
      expect(loadMeshJobsConfig(path)!.work!.budget).toEqual({ autoGrantMax: 4, defaultGrantMs: 7_200_000, ceilingMs: 7_200_000 });
    });

    test("budget decisions require distinct full Mesh installation IDs, not workers", () => {
      const owner = "owner-operator@mesh";
      const coordinator = "coordinator-operator@mesh";
      write(work({ budgetOwnerMeshId: owner, budgetOrchestratorMeshId: coordinator }));
      expect(loadMeshJobsConfig(path)!.work).toMatchObject({ budgetOwnerMeshId: owner, budgetOrchestratorMeshId: coordinator });
      write(work({ budgetOwnerMeshId: "owner" }));
      expect(errorOf(() => loadMeshJobsConfig(path))).toContain("budgetOwnerMeshId");
      write(work({ budgetOwnerMeshId: owner, budgetOrchestratorMeshId: owner }));
      expect(errorOf(() => loadMeshJobsConfig(path))).toContain("budgetOrchestratorMeshId");
      write(work({ budgetOwnerMeshId: coordinator, authorMeshId: coordinator }));
      expect(errorOf(() => loadMeshJobsConfig(path))).toContain("budgetOwnerMeshId");
    });

    test.each([
      ["an unknown key", { moneyPerHour: 3 }],
      ["a non-integer", { defaultGrantMs: 1.5 }],
      ["a ceiling above the grant", { ceilingMs: 10 * 60 * 60_000 }],
      ["a non-object", "5h"],
    ])("%s is rejected", (_name, value) => {
      write(work({ budget: value }));
      expect(errorOf(() => loadMeshJobsConfig(path))).toMatch(/invalid work\.budget/);
    });
  });

  describe("work.externalReviewers", () => {
    const work = (extra: Record<string, unknown> = {}) => valid({
      workers: [{ agent: "finn" }, { agent: "jade" }],
      work: {
        enabled: true, author: "finn", authorActor: "finn-gotako[bot]", authorMeshId: "finn@anima", enqueuer: "finn",
        base: "master", reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]" }], ...extra,
      },
    });

    test("absent means empty", () => {
      write(work());
      expect(loadMeshJobsConfig(path)!.work!.externalReviewers).toEqual([]);
    });

    test("a list of logins is accepted and kept", () => {
      write(work({ externalReviewers: ["review-bot[bot]", "rfcclub"] }));
      expect(loadMeshJobsConfig(path)!.work!.externalReviewers).toEqual(["review-bot[bot]", "rfcclub"]);
    });

    test.each([
      ["a bad login", ["not a login!"]],
      ["a duplicate (any case)", ["rfcclub", "RFCclub"]],
      ["eleven entries", Array.from({ length: 11 }, (_, i) => `user${i}`)],
      ["the author actor", ["finn-gotako[bot]"]],
      ["a non-array", "rfcclub"],
      ["a non-string entry", [7]],
    ])("%s is rejected", (_name, value) => {
      write(work({ externalReviewers: value }));
      expect(errorOf(() => loadMeshJobsConfig(path))).toMatch(/invalid work\.externalReviewers/);
    });
  });

  describe("work.ownerMeshId", () => {
    const work = (extra: Record<string, unknown> = {}) => valid({
      workers: [{ agent: "finn" }],
      work: {
        enabled: true, author: "finn", authorActor: "finn-gotako[bot]", authorMeshId: "finn@anima", enqueuer: "finn",
        base: "master", reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]" }], ...extra,
      },
    });

    test("absent leaves the lane report on the log", () => {
      write(work());
      expect(loadMeshJobsConfig(path)!.work!.ownerMeshId).toBeUndefined();
    });

    test("a mesh ID is accepted and kept; anything else is refused", () => {
      write(work({ ownerMeshId: "owner-mesh-1a2b@m" }));
      const ownerMeshId = loadMeshJobsConfig(path)!.work!.ownerMeshId;
      expect(ownerMeshId).toBe("owner-mesh-1a2b@m");
      // The validated string itself, never the validator that produced it: the scheduled send compares its machine
      // part before anything is sent.
      expect(typeof ownerMeshId).toBe("string");
      // The field is really on the returned config, not merely parsed: the scheduled report reads it from here.
      expect(Object.hasOwn(loadMeshJobsConfig(path)!.work!, "ownerMeshId")).toBe(true);
      for (const value of ["owner", "", 7]) {
        write(work({ ownerMeshId: value }));
        expect(errorOf(() => loadMeshJobsConfig(path))).toMatch(/invalid work\.ownerMeshId/);
      }
    });
  });

  describe("work.staleChangeRequestMs", () => {
    const work = (extra: Record<string, unknown> = {}) => valid({
      workers: [{ agent: "finn" }],
      work: {
        enabled: true, author: "finn", authorActor: "finn-gotako[bot]", authorMeshId: "finn@anima", enqueuer: "finn",
        base: "master", reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]" }], ...extra,
      },
    });

    test("absent means two hours", () => {
      write(work());
      expect(loadMeshJobsConfig(path)!.work!.staleChangeRequestMs).toBe(7_200_000);
    });

    test("an accepted deadline is kept", () => {
      write(work({ staleChangeRequestMs: 60_000 }));
      expect(loadMeshJobsConfig(path)!.work!.staleChangeRequestMs).toBe(60_000);
    });

    test.each([
      ["a string", "7200000"],
      ["below the minimum", 59_999],
      ["above the maximum", 7 * 24 * 3_600_000 + 1],
      ["not an integer", 60_000.5],
    ])("%s is rejected", (_name, value) => {
      write(work({ staleChangeRequestMs: value }));
      expect(errorOf(() => loadMeshJobsConfig(path))).toMatch(/invalid work\.staleChangeRequestMs/);
    });
  });

  describe("work.reviseStallMs", () => {
    const work = (extra: Record<string, unknown> = {}) => valid({
      workers: [{ agent: "finn" }],
      work: {
        enabled: true, author: "finn", authorActor: "finn-gotako[bot]", authorMeshId: "finn@anima", enqueuer: "finn",
        base: "master", reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]" }], ...extra,
      },
    });

    test("absent means two hours", () => {
      write(work());
      expect(loadMeshJobsConfig(path)!.work!.reviseStallMs).toBe(7_200_000);
    });

    test("an accepted deadline is kept", () => {
      write(work({ reviseStallMs: 900_000 }));
      expect(loadMeshJobsConfig(path)!.work!.reviseStallMs).toBe(900_000);
    });

    test.each([
      ["a string", "7200000"],
      ["below the minimum", 59_999],
      ["above the maximum", 7 * 24 * 3_600_000 + 1],
      ["not an integer", 60_000.5],
    ])("%s is rejected", (_name, value) => {
      write(work({ reviseStallMs: value }));
      expect(errorOf(() => loadMeshJobsConfig(path))).toMatch(/invalid work\.reviseStallMs/);
    });
  });

  describe("work.reviewerLoadCap and work.reviewersPerPullRequestCap", () => {
    const work = (extra: Record<string, unknown> = {}) => valid({
      workers: [{ agent: "finn" }],
      work: {
        enabled: true, author: "finn", authorActor: "finn-gotako[bot]", authorMeshId: "finn@anima", enqueuer: "finn",
        base: "master", reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]" }], ...extra,
      },
    });

    test("absent means both caps are off", () => {
      write(work());
      const parsed = loadMeshJobsConfig(path)!.work!;
      expect(parsed.reviewerLoadCap).toBeUndefined();
      expect(parsed.reviewersPerPullRequestCap).toBeUndefined();
    });

    test("accepted caps are kept", () => {
      write(work({ reviewerLoadCap: 2, reviewersPerPullRequestCap: 2 }));
      const parsed = loadMeshJobsConfig(path)!.work!;
      expect(parsed.reviewerLoadCap).toBe(2);
      expect(parsed.reviewersPerPullRequestCap).toBe(2);
    });

    test.each([
      ["a string", "2"], ["zero", 0], ["negative", -1], ["not an integer", 1.5],
    ])("%s is rejected", (_name, value) => {
      for (const field of ["reviewerLoadCap", "reviewersPerPullRequestCap"] as const) {
        write(work({ [field]: value }));
        expect(errorOf(() => loadMeshJobsConfig(path))).toMatch(new RegExp(`invalid work\\.${field}`));
      }
    });
  });

  describe("work.fallback", () => {
    const work = (extra: Record<string, unknown> = {}) => valid({
      workers: [{ agent: "finn" }],
      work: {
        enabled: true, author: "finn", authorActor: "finn-gotako[bot]", authorMeshId: "finn@anima", enqueuer: "finn",
        base: "master", reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]" }],
        provider: "kourier", model: "deepseek-v4.1-flash", ...extra,
      },
    });

    test("absent means no fallback", () => {
      write(work());
      expect(loadMeshJobsConfig(path)!.work!.fallback).toBeUndefined();
    });

    test("a provider and model are kept", () => {
      write(work({ fallback: { provider: "stepfun", model: "step-3.7-flash" } }));
      expect(loadMeshJobsConfig(path)!.work!.fallback).toEqual({ provider: "stepfun", model: "step-3.7-flash" });
    });

    test.each([
      ["a string", "stepfun"],
      ["a missing model", { provider: "stepfun" }],
      ["an empty provider", { provider: "", model: "m" }],
      ["an unknown field", { provider: "stepfun", model: "m", key: "x" }],
    ])("%s is rejected", (_name, value) => {
      write(work({ fallback: value }));
      expect(errorOf(() => loadMeshJobsConfig(path))).toMatch(/invalid work\.fallback/);
    });
  });

  describe("work.providerCaps", () => {
    const work = (extra: Record<string, unknown> = {}) => valid({
      workers: [{ agent: "finn" }],
      work: {
        enabled: true, author: "finn", authorActor: "finn-gotako[bot]", authorMeshId: "finn@anima", enqueuer: "finn",
        base: "master", reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]" }],
        provider: "kourier", model: "deepseek-v4.1-flash", ...extra,
      },
    });

    test("a provider's session pool is kept", () => {
      write(work({ providerCaps: { kourier: { maxConcurrentSessions: 1 } } }));
      expect(loadMeshJobsConfig(path)!.work!.providerCaps).toEqual({ kourier: { maxConcurrentSessions: 1 } });
    });

    test("a bad pool is named providerCaps even when profiles are present (issue #740)", () => {
      // Both maps present and only the pool bad: the report must name the pool, not the profiles.
      write(work({
        defaultProfile: "steady",
        profiles: { steady: { provider: "kourier", model: "m" } },
        providerCaps: { kourier: { maxConcurrentSessions: 0 } },
      }));
      expect(errorOf(() => loadMeshJobsConfig(path))).toMatch(/invalid work\.providerCaps/);
    });

    test("a pool is validated with the profiles it belongs to", () => {
      write(work({ providerCaps: { kourier: { maxConcurrentSessions: 0 } } }));
      expect(errorOf(() => loadMeshJobsConfig(path))).toMatch(/invalid work\.providerCaps/);
      write(work({ providerCaps: { kourier: { maxConcurrentSessions: 1, key: "x" } } }));
      expect(errorOf(() => loadMeshJobsConfig(path))).toMatch(/invalid work\.providerCaps/);
    });

    test("a partial profile cap inherits the host's work caps, not the built-in defaults", () => {
      write(work({
        caps: { sessionWallMs: 120_000, maxIterationsPerSession: 11 },
        defaultProfile: "steady",
        profiles: { steady: { provider: "kourier", model: "m", caps: { maxStalledRounds: 6 } } },
      }));
      const profiles = loadMeshJobsConfig(path)!.work!.profiles!;
      expect(profiles.profiles.steady!.caps).toMatchObject({ maxStalledRounds: 6, sessionWallMs: 120_000, maxIterationsPerSession: 11 });
    });
  });

  describe("work.extraAuthors", () => {
    const work = (extra: Record<string, unknown> = {}) => valid({
      workers: [{ agent: "finn" }, { agent: "jade" }, { agent: "cleo" }, { agent: "kai" }],
      work: {
        enabled: true, author: "finn", authorActor: "finn-gotako[bot]", authorMeshId: "finn@anima", enqueuer: "finn",
        base: "master", reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]" }], ...extra,
      },
    });

    test("work-pool-lane-config: defaults to the author count and accepts a smaller limit", () => {
      const extraAuthors = [{ agent: "jade", meshId: "jade@anima" }];
      write(work({ extraAuthors }));
      expect(Reflect.get(loadMeshJobsConfig(path)!.work!, "maxConcurrentWorks")).toBe(2);
      write(work({ extraAuthors, maxConcurrentWorks: 1 }));
      expect(Reflect.get(loadMeshJobsConfig(path)!.work!, "maxConcurrentWorks")).toBe(1);
      for (const maxConcurrentWorks of [0, -1, 1.5, "2", Number.MAX_SAFE_INTEGER + 1]) {
        write(work({ extraAuthors, maxConcurrentWorks }));
        expect(errorOf(() => loadMeshJobsConfig(path))).toMatch(/invalid work\.maxConcurrentWorks/);
      }
    });

    test("absent means no extra authors", () => {
      write(work());
      expect(loadMeshJobsConfig(path)!.work!.extraAuthors).toEqual([]);
    });

    test("a list of listed workers with mesh IDs is accepted and kept", () => {
      write(work({ extraAuthors: [{ agent: "jade", meshId: "jade@anima" }, { agent: "kai", meshId: "kai@anima" }] }));
      expect(loadMeshJobsConfig(path)!.work!.extraAuthors).toEqual([
        { agent: "jade", meshId: "jade@anima" }, { agent: "kai", meshId: "kai@anima" },
      ]);
    });

    test("each extra author carries its own GitHub actor, and it is kept", () => {
      write(work({ extraAuthors: [{ agent: "jade", meshId: "jade@anima", actor: "jade-gotako[bot]" }, { agent: "kai", meshId: "kai@anima" }] }));
      expect(loadMeshJobsConfig(path)!.work!.extraAuthors).toEqual([
        { agent: "jade", meshId: "jade@anima", actor: "jade-gotako[bot]" }, { agent: "kai", meshId: "kai@anima" },
      ]);
    });

    test.each([
      ["an actor that is not a login", [{ agent: "jade", meshId: "jade@anima", actor: "not a login" }]],
      ["a non-string actor", [{ agent: "jade", meshId: "jade@anima", actor: 7 }]],
      ["the primary author's actor", [{ agent: "jade", meshId: "jade@anima", actor: "FINN-gotako[bot]" }]],
      ["a reviewer's login", [{ agent: "jade", meshId: "jade@anima", actor: "cleo-gotako[bot]" }]],
      ["a duplicate actor", [
        { agent: "jade", meshId: "jade@anima", actor: "jade-gotako[bot]" },
        { agent: "kai", meshId: "kai@anima", actor: "JADE-gotako[bot]" },
      ]],
    ])("%s is rejected", (_name, value) => {
      write(work({ extraAuthors: value }));
      expect(errorOf(() => loadMeshJobsConfig(path))).toMatch(/invalid work\.extraAuthors/);
    });

    test("a config with reviewers, outside reviewers and extra authors naming actors loads through the full parse", () => {
      write(work({
        extraAuthors: [{ agent: "jade", meshId: "jade@anima", actor: "jade-gotako[bot]" }, { agent: "kai", meshId: "kai@anima", actor: "kai-gotako[bot]" }],
        externalReviewers: ["outside-reviewer"],
      }));
      const loaded = loadMeshJobsConfig(path)!.work!;
      expect(loaded.reviewers).toEqual([{ agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]" }]);
      expect(loaded.externalReviewers).toEqual(["outside-reviewer"]);
      expect(loaded.extraAuthors).toEqual([
        { agent: "jade", meshId: "jade@anima", actor: "jade-gotako[bot]" }, { agent: "kai", meshId: "kai@anima", actor: "kai-gotako[bot]" },
      ]);
    });

    test("an external reviewer may not use an extra author's actor", () => {
      write(work({
        extraAuthors: [{ agent: "jade", meshId: "jade@anima", actor: "jade-gotako[bot]" }],
        externalReviewers: ["JADE-gotako[bot]"],
      }));
      expect(errorOf(() => loadMeshJobsConfig(path))).toMatch(/invalid work\.extraAuthors/);
    });

    test("an external reviewer may still not use the primary author's actor", () => {
      write(work({ extraAuthors: [{ agent: "jade", meshId: "jade@anima", actor: "jade-gotako[bot]" }], externalReviewers: ["FINN-gotako[bot]"] }));
      expect(errorOf(() => loadMeshJobsConfig(path))).toMatch(/invalid work\.externalReviewers/);
    });

    test.each([
      ["an agent that is not a worker", [{ agent: "ghost", meshId: "ghost@anima" }]],
      ["the primary author again", [{ agent: "finn", meshId: "finn2@anima" }]],
      ["the primary author's mesh ID", [{ agent: "jade", meshId: "finn@anima" }]],
      ["a reviewer agent", [{ agent: "cleo", meshId: "cleo2@anima" }]],
      ["a reviewer's mesh ID", [{ agent: "jade", meshId: "cleo@anima" }]],
      ["a duplicate agent", [{ agent: "jade", meshId: "jade@anima" }, { agent: "jade", meshId: "jade2@anima" }]],
      ["a duplicate mesh ID", [{ agent: "jade", meshId: "jade@anima" }, { agent: "kai", meshId: "jade@anima" }]],
      ["a bad mesh ID", [{ agent: "jade", meshId: "not a mesh id" }]],
      ["a non-array", "jade"],
      ["a non-object entry", ["jade"]],
    ])("%s is rejected", (_name, value) => {
      write(work({ extraAuthors: value }));
      expect(errorOf(() => loadMeshJobsConfig(path))).toMatch(/invalid work\.extraAuthors/);
    });
  });

  describe("work.codeMap (#278)", () => {
    const work = (extra: Record<string, unknown> = {}) => valid({
      workers: [{ agent: "finn" }],
      work: {
        enabled: true, author: "finn", authorActor: "finn-gotako[bot]", authorMeshId: "finn@anima",
        enqueuer: "finn", base: "master",
        reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]" }],
        ...extra,
      },
    });

    test("parses valid opt-in work.codeMap with ignorePaths and bounds", () => {
      write(work({
        codeMap: {
          enabled: true,
          binary: "/usr/local/bin/fovea",
          timeoutMs: 8000,
          maxMemoryMb: 256,
          memoryPollMs: 50,
          maxFilesHint: 4000,
          maxOutputChars: 12000,
          useDefaultIgnoreProfile: true,
          ignorePaths: ["docs-site", "openspec/changes/"],
        },
      }));
      const loaded = loadMeshJobsConfig(path)!.work!.codeMap!;
      expect(loaded).toEqual({
        enabled: true,
        binary: "/usr/local/bin/fovea",
        timeoutMs: 8000,
        maxMemoryMb: 256,
        memoryPollMs: 50,
        maxFilesHint: 4000,
        maxOutputChars: 12000,
        useDefaultIgnoreProfile: true,
        ignorePaths: ["docs-site", "openspec/changes"],
      });
    });

    test.each([
      ["missing enabled", { binary: "/usr/local/bin/fovea" }, /invalid work\.codeMap\.enabled/],
      ["relative binary when enabled", { enabled: true, binary: "fovea" }, /invalid work\.codeMap\.binary/],
      ["empty binary when enabled", { enabled: true, binary: "" }, /invalid work\.codeMap\.binary/],
      ["unknown key", { enabled: false, bogus: 1 }, /invalid work\.codeMap\.bogus/],
      ["out of bounds timeout", { enabled: false, timeoutMs: 10 }, /invalid work\.codeMap\.timeoutMs/],
      ["unsafe ignorePath", { enabled: false, ignorePaths: ["../secret"] }, /invalid work\.codeMap\.ignorePaths/],
      ["dotgit ignorePath", { enabled: false, ignorePaths: [".git/hooks"] }, /invalid work\.codeMap\.ignorePaths/],
    ])("rejects %s", (_label, codeMap, pattern) => {
      write(work({ codeMap }));
      expect(errorOf(() => loadMeshJobsConfig(path))).toMatch(pattern);
    });
  });

  describe("work.walker (#276)", () => {
    const work = (extra: Record<string, unknown> = {}) => valid({
      workers: [{ agent: "finn" }],
      work: {
        enabled: true, author: "finn", authorActor: "finn-gotako[bot]", authorMeshId: "finn@anima",
        enqueuer: "finn", base: "master",
        reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]" }],
        ...extra,
      },
    });

    test("parses valid work.walker and rejects incomplete/invalid pairs", () => {
      write(work({ walker: { provider: "anthropic", model: "claude-opus" } }));
      expect(loadMeshJobsConfig(path)!.work!.walker).toEqual({ provider: "anthropic", model: "claude-opus" });

      for (const bad of [null, "opus", { provider: "anthropic" }, { provider: "", model: "m" }, { provider: "p", model: "m", extra: 1 }]) {
        write(work({ walker: bad }));
        expect(errorOf(() => loadMeshJobsConfig(path))).toMatch(/invalid work\.walker/);
      }
    });
  });

  describe("work reviewers outside the pool (rfcclub/anima#823)", () => {
    const work = (extra: Record<string, unknown> = {}) => valid({
      workers: [{ agent: "finn" }],
      work: {
        enabled: true, author: "finn", authorActor: "finn-gotako[bot]", authorMeshId: "finn@anima", enqueuer: "finn",
        base: "master", reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]" }], ...extra,
      },
    });

    test("a reviewer declared outside the pool keeps that flag, and the default keeps no flag", () => {
      write(work({ reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]", pool: false }] }));
      expect(loadMeshJobsConfig(path)!.work!.reviewers).toEqual([
        { agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]", pool: false },
      ]);
      write(work());
      expect(Object.keys(loadMeshJobsConfig(path)!.work!.reviewers[0]!)).not.toContain("pool");
    });

    test.each([
      ["a string", "false"],
      ["a number", 0],
    ])("%s is rejected", (_name, pool) => {
      write(work({ reviewers: [{ agent: "cleo", meshId: "cleo@anima", login: "cleo-gotako[bot]", pool }] }));
      expect(errorOf(() => loadMeshJobsConfig(path))).toMatch(/invalid work\.reviewers/);
    });
  });
});
