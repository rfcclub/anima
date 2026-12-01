import { describe, expect, test } from "bun:test";
import type { ChangedFile } from "../../src/work/publish-snapshot";
import { judgeCheckpointTree, runHostCheckpoint, type HostCheckpointDeps } from "../../src/work/publish-checkpoint";

const TREE = "1".repeat(40);
const COMMIT = "2".repeat(40);

function file(path: string, added = 3, deleted = 0): ChangedFile {
  return { path, added, deleted, binary: false };
}

// Fake credential, assembled from parts so no credential-shaped literal sits in this file.
const fakeToken = "ghp_" + "a".repeat(36);

interface Fakes {
  deps: HostCheckpointDeps;
  calls: string[];
  adopted: string[];
}

function fakes(options: {
  files?: ChangedFile[];
  texts?: Record<string, string | undefined>;
  guard?: (call: number) => Promise<void>;
  fetchBase?: () => void;
  judge?: () => never;
  commit?: () => string;
  adopt?: (record: (sha: string) => void) => void;
} = {}): Fakes {
  const calls: string[] = [];
  const adopted: string[] = [];
  let guards = 0;
  const texts = options.texts ?? {};
  const deps: HostCheckpointDeps = {
    guard: async () => {
      guards++;
      calls.push("guard");
      await (options.guard ?? (async () => {}))(guards);
    },
    fetchBase: () => {
      calls.push("fetchBase");
      (options.fetchBase ?? (() => {}))();
    },
    judge: () => {
      calls.push("judge");
      if (options.judge) options.judge();
      return judgeCheckpointTree({
        snapshot: () => ({ treeHash: TREE, files: options.files ?? [file("src/a.ts")] }),
        // A path the test did not name reads as plain, publishable text: the real reader fails closed on undefined.
        readText: (path) => (path in texts ? texts[path] : "export const a = 1;\n"),
      });
    },
    commit: () => {
      calls.push("commit");
      return (options.commit ?? (() => COMMIT))();
    },
    adopt: (sha, record) => {
      calls.push("adopt");
      (options.adopt ?? (() => {}))(record);
      adopted.push(sha);
    },
  };
  return { deps, calls, adopted };
}

describe("judgeCheckpointTree", () => {
  test("#682 a plain change passes and keeps the tree hash", () => {
    const outcome = judgeCheckpointTree({
      snapshot: () => ({ treeHash: TREE, files: [file("src/a.ts")] }),
      readText: () => "export const a = 1;\n",
    });
    expect(outcome).toMatchObject({ ok: true, treeHash: TREE });
  });

  test("#682 a generated file is never part of the checkpoint", () => {
    const outcome = judgeCheckpointTree({
      snapshot: () => ({ treeHash: TREE, files: [file("src/a.ts"), file("deep/.orca-verify.json")] }),
      readText: () => "x\n",
    });
    if (!outcome.ok) throw new Error(outcome.check);
    expect(outcome.files.map((f) => f.path)).toEqual(["src/a.ts"]);
  });

  test("#682 an empty change is refused", () => {
    const outcome = judgeCheckpointTree({ snapshot: () => ({ treeHash: TREE, files: [] }), readText: () => "" });
    expect(outcome).toEqual({ ok: false, check: "no-change", detail: "the change is empty" });
  });

  test("#682 a secret is refused with its check name and no content", () => {
    const outcome = judgeCheckpointTree({
      snapshot: () => ({ treeHash: TREE, files: [file("src/config.ts")] }),
      readText: () => `export const token = "${fakeToken}";\n`,
    });
    if (outcome.ok) throw new Error("expected a refusal");
    expect(outcome.check).toBe("secret-found");
    expect(JSON.stringify(outcome)).not.toContain(fakeToken);
  });

  test("#682 a denied path is refused", () => {
    const outcome = judgeCheckpointTree({
      snapshot: () => ({ treeHash: TREE, files: [file(".github/workflows/ci.yml")] }),
      readText: () => "on: push\n",
    });
    if (outcome.ok) throw new Error("expected a refusal");
    expect(outcome.check).toBe("denied-path");
  });
});

describe("runHostCheckpoint", () => {
  test("#682 commits and adopts in order, and never pushes", async () => {
    const { deps, calls, adopted } = fakes();
    const result = await runHostCheckpoint(deps);
    expect(calls).toEqual(["guard", "fetchBase", "judge", "guard", "commit", "adopt"]);
    expect(adopted).toEqual([COMMIT]);
    expect(result).toMatchObject({ checked: true, sha: COMMIT });
    expect(Object.keys(result)).not.toContain("pushed");
  });

  test("#682 a refused check blocks with the check name and writes nothing", async () => {
    const { deps, calls } = fakes({ files: [file(".env")] });
    const result = await runHostCheckpoint(deps);
    expect(result).toEqual({ checked: false, reason: "denied-path", pushed: false });
    expect(calls).toEqual(["guard", "fetchBase", "judge"]);
  });

  test("#682 a failed base fetch or commit is a refused checkpoint, not a crash", async () => {
    const fetchFails = fakes({ fetchBase: () => { throw new Error("no base"); } });
    expect(await runHostCheckpoint(fetchFails.deps)).toEqual({ checked: false, reason: "error", pushed: false });
    expect(fetchFails.adopted).toEqual([]);

    const commitFails = fakes({ commit: () => { throw new Error("commit-tree failed"); } });
    expect(await runHostCheckpoint(commitFails.deps)).toEqual({ checked: false, reason: "error", pushed: false });
    expect(commitFails.adopted).toEqual([]);
  });

  test("#682 the adoption reports the recorded commit before the tree is reset", async () => {
    const order: string[] = [];
    const { deps } = fakes({ adopt: (record) => {
      order.push("branch-moved");
      record(COMMIT);
      order.push("tree-reset");
    } });
    const result = await runHostCheckpoint({ ...deps, onAdopted: (sha) => { order.push(`recorded:${sha}`); } });

    expect(result).toMatchObject({ checked: true, sha: COMMIT });
    // The durable record exists while the branch holds the commit and before the tree moves to it, so a host that
    // dies in the reset left the event the next session recognises (rfcclub/anima#682).
    expect(order).toEqual(["branch-moved", `recorded:${COMMIT}`, "tree-reset"]);
  });

  test("#682 a guard throw propagates (a lost lease is not a refusal)", async () => {
    const { deps } = fakes({ guard: async (call) => { if (call === 2) throw new Error("lease lost"); } });
    await expect(runHostCheckpoint(deps)).rejects.toThrow("lease lost");
  });
});
