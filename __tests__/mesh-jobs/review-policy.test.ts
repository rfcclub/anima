import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeTool } from "../../src/tools/executor";
import { readReviewTree, reviewTurnPolicy } from "../../src/mesh-jobs/review-policy";

let root: string;
let tree: string;
let room: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "review-policy-test-"));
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
    expect(out).toContain("cwd-outside-roots");
  });

  test("without a checkout the review keeps its configured policy and claims no root", () => {
    const plain = reviewTurnPolicy({ allowedRoots: [room], allowedTools: ["anima_github", "read"] }, undefined);
    expect(plain.readOnlyRoots ?? []).toEqual([]);
    expect(plain.allowedTools).toEqual(["anima_github", "read"]);
  });
});
