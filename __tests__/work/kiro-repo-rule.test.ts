import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createLaneSlotReloader } from "../../src/work/lane-slot-reload";
import { parseKiroSlotConfig, resolveLaneSlots, type ResolvedLaneSlots } from "../../src/work/lane-providers";

const KEY = "ANIMA_WORK_ORDER_KIRO_PRIVATE_REPOS";
const base = {
  ANIMA_WORK_ORDER_PROVIDERS: "kiro:auto:2",
  ANIMA_WORK_ORDER_KIRO_REPOS: "owner/public,owner/secret,owner/unreadable",
};
const deps = {
  create: async () => ({}),
  repositoryVisibility: async (repo: string) =>
    repo === "owner/public" ? "public" : repo === "owner/secret" ? "private" : "unknown",
};

async function repos(env: Record<string, string>): Promise<readonly string[] | undefined> {
  const resolved = await resolveLaneSlots(env, deps);
  if ("error" in resolved) throw new Error(resolved.error);
  const lane = resolved.lanes?.[0];
  return lane?.kind === "kiro" ? lane.repos : undefined;
}

describe("repositories a Kiro work slot takes", () => {
  test("without the opt-in only a public repository of the list is taken", async () => {
    expect(await repos(base)).toEqual(["owner/public"]);
  });

  test("a repository the operator opts in is taken, listed or not", async () => {
    expect(await repos({ ...base, [KEY]: "Owner/Secret,owner/other-secret" })).toEqual([
      "owner/public",
      "owner/secret",
      "owner/other-secret",
    ]);
  });

  test("the opt-in list is validated like the repository list", () => {
    expect(parseKiroSlotConfig({ [KEY]: "not-a-repo" })).toEqual({ error: expect.stringContaining(KEY) });
  });

  test("changing only the opt-in list changes the slots while the lane runs", async () => {
    let env: Record<string, string> = { ...base };
    const initial = (await resolveLaneSlots(env, deps)) as ResolvedLaneSlots;
    const applied: ResolvedLaneSlots[] = [];
    const reloader = createLaneSlotReloader({
      initial,
      readEnv: () => env,
      resolve: (next) => resolveLaneSlots(next, deps),
      apply: (next) => applied.push(next),
    });
    env = { ...base, [KEY]: "owner/secret" };
    expect(await reloader.poll()).toBe("applied");
    expect(applied[0]?.kiroConfig?.privateRepos).toEqual(["owner/secret"]);
  });
});

describe("Kiro repository rule laws (gdp-wired)", () => {
  const bin = join("node_modules", ".bin", "gdp-wired");
  const root = join(import.meta.dir, "..", "..");
  const check = (file: string) => {
    const run = Bun.spawnSync([bin, "check", "--no-propose", file], { cwd: root, stdout: "pipe", stderr: "pipe" });
    return { code: run.exitCode, out: run.stdout.toString() + run.stderr.toString() };
  };
  const installed = existsSync(join(root, bin));

  test.skipIf(!installed)("the real rule proves all its laws", () => {
    const res = check("src/work/kiro-repo-rule.ts");
    expect(res.out).toContain("4 of 4 stated laws proven");
    expect(res.code).toBe(0);
  }, 60_000);

  test.skipIf(!installed)("negative control: taking every listed repository is refused", () => {
    const res = check("test/fixtures/gdp/kiro-repo-rule-broken.ts");
    expect(res.out).toContain("broken");
    expect(res.code).toBe(1);
  }, 60_000);
});
