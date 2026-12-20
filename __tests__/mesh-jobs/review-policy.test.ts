import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeTool } from "../../src/tools/executor";
import { readReviewTree, reviewTurnPolicy } from "../../src/mesh-jobs/review-policy";

let root: string;
let tree: string;
let room: string;

beforeAll(() => {
  // Resolved, because the code under test returns the real path and macOS reaches its temp directory through a link.
  root = realpathSync(mkdtempSync(join(tmpdir(), "review-policy-test-")));
  tree = join(root, "tree");
  room = join(root, "room");
  mkdirSync(join(tree, "src"), { recursive: true });
  mkdirSync(room, { recursive: true });
  writeFileSync(join(tree, "src", "work.ts"), "export const atHead = \"REVIEWED_HEAD\";\n");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

function call(name: string, args: Record<string, unknown>) {
  return { id: "1", name, arguments: JSON.stringify(args) };
}

describe("readReviewTree (#725)", () => {
  test("accepts only an absolute existing directory and resolves it", () => {
    expect(readReviewTree(tree)).toBe(tree);
    expect(readReviewTree("src")).toBeUndefined();
    expect(readReviewTree(`${tree}/../tree`)).toBeUndefined();
    expect(readReviewTree(join(tree, "src", "work.ts"))).toBeUndefined();
    expect(readReviewTree(join(root, "missing"))).toBeUndefined();
    expect(readReviewTree("")).toBeUndefined();
    expect(readReviewTree(true)).toBeUndefined();
  });

  test("a Windows-style separator or a lexically traversing path grants no reads at all", () => {
    // A backslash is not a separator on this host: taking it as one would resolve a path nothing here opened.
    expect(readReviewTree(`${tree}\\src`)).toBeUndefined();
    expect(readReviewTree(`${tree}\\src\\..\\..`)).toBeUndefined();
    // `..` anywhere in the value is refused before anything is opened, so a caller cannot walk out of the tree.
    expect(readReviewTree(`${tree}/src/../../room`)).toBeUndefined();
    expect(readReviewTree(`${tree}/../../etc`)).toBeUndefined();
  });

  test("a symlink inside the tree is resolved, not followed blindly out of it", () => {
    symlinkSync(root, join(tree, "escape"), "dir");
    // The checkout is a symlink: the value is canonicalized before it is granted, so the policy compares real paths.
    expect(readReviewTree(join(tree, "escape"))).toBe(realpathSync(root));
    // Traversing a symlink and then leaving it again is refused lexically, before the symlink is ever read.
    expect(readReviewTree(join(tree, "escape", "..", "room"))).toBeUndefined();
    // A value that resolves through a symlink to something outside the tree is granted only as that one directory,
    // canonicalized, so the policy enforcer's own comparison sees a real path (#725).
    symlinkSync(join(root, "room"), join(root, "alias"), "dir");
    expect(readReviewTree(join(root, "alias"))).toBe(realpathSync(join(root, "room")));
  });
});

describe("reviewTurnPolicy (#725)", () => {
  // Built per test: `tree` exists only after `beforeAll`, and a policy made at collection time would claim `undefined`.
  const policy = () => reviewTurnPolicy({ allowedRoots: [room], allowedTools: ["anima_github", "read", "write", "bash"] }, tree);
  const quiet = () => ({ policy: policy(), cwd: tree, agentName: "jade", logViolation: () => {}, logCommand: () => {} });

  test("a reviewer reads a repository-relative path at the reviewed head", async () => {
    const out = await executeTool(call("read", { path: "src/work.ts" }), quiet());
    expect(out).toContain("REVIEWED_HEAD");
  });

  test("a write or edit to the checkout is refused, not warned about", async () => {
    const write = await executeTool(call("write", { path: "src/work.ts", content: "tampered" }), quiet());
    expect(write).toContain("read-only-root");
    expect(readFileSync(join(tree, "src", "work.ts"), "utf-8")).toContain("REVIEWED_HEAD");
    const edit = await executeTool(call("edit", { path: "src/work.ts", old_string: "REVIEWED_HEAD", new_string: "x" }), quiet());
    expect(edit).toContain("read-only-root");
  });

  test("bash is not granted the checkout, so a review cannot write through a shell", async () => {
    const out = await executeTool(call("bash", { command: "echo x > src/work.ts" }), quiet());
    // Refused either because the checkout is outside every allowed root or because it is a read-only root.
    expect(out).toMatch(/cwd-outside-roots|read-only-root/);
  });

  test("without a checkout the review keeps its configured policy and claims no root", () => {
    const plain = reviewTurnPolicy({ allowedRoots: [room], allowedTools: ["anima_github", "read"] }, undefined);
    expect(plain.readOnlyRoots ?? []).toEqual([]);
    expect(plain.allowedTools).toEqual(["anima_github", "read"]);
  });

  test("the review turn carries the review-only GitHub allowlist (#280)", () => {
    const plain = reviewTurnPolicy({ allowedRoots: [room], allowedTools: ["anima_github", "read"] }, undefined);
    expect(plain.allowedGithubActions).toEqual(["review", "review_threads"]);
  });
});

describe("a checkout nested inside an allowed root (rfcclub/anima#729 review)", () => {
  test("the review turn never gets bash when it has a checkout", () => {
    const policy = reviewTurnPolicy({ allowedTools: ["bash", "read", "grep", "glob"], allowedRoots: [root] }, tree);
    expect(policy.allowedTools).not.toContain("bash");
    expect(policy.allowedTools).toContain("read");
  });

  test("a write into the checkout is refused even though an allowed root contains it", async () => {
    const policy = reviewTurnPolicy({ allowedTools: ["write", "read"], allowedRoots: [root] }, tree);
    const { checkPolicy } = await import("../../src/tools/policy-enforcer");
    expect(checkPolicy({ tool: "write", args: { path: join(tree, "src", "x.ts"), content: "CHANGED" }, policy }).allowed).toBe(false);
    expect(checkPolicy({ tool: "bash", args: { command: "printf CHANGED > src/x.ts" }, policy, cwd: tree }).allowed).toBe(false);
  });
});
