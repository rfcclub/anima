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
});
