// Deterministic symlink race: a writer replaces a directory that was already
// walked (and whose document was already resolved and checked) with a link to
// the outside tree, in the window just before the document is opened.
import { mock } from "bun:test";
import * as fs from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

const [root, outside, index] = process.argv.slice(2);
if (!root || !outside || !index || !isAbsolute(root) || !isAbsolute(outside) || !isAbsolute(index) ||
    !basename(root).startsWith("shared-knowledge-race-")) {
  throw Error("unsafe fixture paths");
}

const realRoot = fs.realpathSync(root) as string;
const realOutside = fs.realpathSync(outside) as string;
const swappedSource = "notes";
const swappedDirectory = join(realRoot, swappedSource);
let swapped = false;

// The writer's win: the checked directory becomes a link to the outside tree,
// whose file carries the same name. Only the identity of the object that is
// actually opened can tell them apart.
function swap(): void {
  fs.rmSync(swappedDirectory, { recursive: true, force: true });
  fs.symlinkSync(realOutside, swappedDirectory);
  swapped = true;
}

const realOpenSync = fs.openSync as (...args: unknown[]) => number;

mock.module("node:fs", () => ({
  ...fs,
  // Swap before the first document inside the checked directory is opened, so
  // the open itself is the moment that follows a swapped path component. The
  // directory is identified by resolving the parent of the path being opened,
  // not by matching a prefix: the temporary directory may itself be reached
  // through a symlink (macOS `/tmp`, a symlinked `TMPDIR`), so the path handed
  // to `openSync` need not start with the realpath of the root.
  openSync: (path: unknown, ...rest: unknown[]) => {
    if (!swapped && typeof path === "string") {
      let parent: string | null = null;
      try {
        parent = fs.realpathSync(dirname(resolve(path)));
      } catch {
        // The parent is already gone: nothing to swap, let the open fail.
      }
      if (parent === swappedDirectory) swap();
    }
    return realOpenSync(path, ...rest);
  },
}));

const { refreshKnowledgeIndex, queryKnowledge } = await import(
  "../../../src/shared-knowledge/knowledge-index.ts"
);

refreshKnowledgeIndex({ root, index });
console.log(JSON.stringify({
  swapped,
  leaked: queryKnowledge({ index, query: "credential material", topK: 5 }).map((hit) => hit.path),
  inside: queryKnowledge({ index, query: "compost schedule", topK: 5 }).map((hit) => hit.path),
}));
