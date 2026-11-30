import { lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isGeneratedPath } from "./generated-excludes";
import type { TreeRead } from "./stops";

/**
 * Remove the untracked host-generated paths from a work tree during an explicit operator recovery
 * (rfcclub/anima#711). Only the shared generated list is touched: they are reproducible, and the next
 * session must not run on bytes the checkpoint never established. Returns the removed relative paths.
 */
export function removeGeneratedPaths(tree: string, read: TreeRead): string[] {
  const listed = read(tree, ["ls-files", "--others", "-z"]).split("\0").filter(Boolean);
  const candidates = listed.filter((path) =>
    isGeneratedPath(path) && path.split("/").every((part) => part !== "" && part !== "." && part !== ".."));
  const removed: string[] = [];
  for (const path of candidates) {
    const full = join(tree, path);
    try {
      lstatSync(full);
    } catch {
      continue;
    }
    rmSync(full, { recursive: true, force: true });
    removed.push(path);
  }
  return removed;
}
