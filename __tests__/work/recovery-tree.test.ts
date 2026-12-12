/**
 * The recovery tree check refuses a tree with untracked paths, ignored ones included (rfcclub/anima#800). The stop
 * record does not establish the contents of a path nobody committed, and "ignored" is a statement about a
 * repository's `.gitignore`, not about who wrote the bytes: a build cache or a temporary test directory is still a
 * file no checkpoint proved. The decision is stated in the change spec and pinned here, so relaxing it later is a
 * deliberate change rather than an accident of a Git flag.
 */

import { describe, expect, test } from "bun:test";
import { RecoveryTreeError, verifyRecoveryTree } from "../../src/work/recovery-tree";
import type { TreeRead } from "../../src/work/stops";

const HEAD = "a".repeat(40);

/** A clean, empty tree whose only variable is the `--others` listing, which Git also fills with ignored paths. */
function read(others: readonly string[]): TreeRead {
  return (_tree, args) => {
    if (args[0] === "ls-files" && args.includes("--others")) return others.map((path) => `${path}\0`).join("");
    return "";
  };
}

describe("the recovery tree check and ignored build artifacts", () => {
  test("an ignored build artifact and temporary test directory still count as an untracked tree", () => {
    expect(() => verifyRecoveryTree("/tree", HEAD, read(["cache.tsbuildinfo", "tmp-test-dir/out.bin"])))
      .toThrow(RecoveryTreeError);
    expect(() => verifyRecoveryTree("/tree", HEAD, read(["cache.tsbuildinfo"])))
      .toThrow("work tree has untracked files, including ignored files");
  });

  test("a tree with no untracked path passes the check", () => {
    expect(() => verifyRecoveryTree("/tree", HEAD, read([]))).not.toThrow();
  });
});
