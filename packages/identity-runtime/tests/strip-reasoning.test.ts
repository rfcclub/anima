import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RemoteContinuityPort } from "../../../src/identity-runtime/contract/remote-continuity.ts";
import { stripReasoning, stripReasoningDeep } from "../src/strip-reasoning.ts";
import { TenantIdentityRuntime } from "../src/tenant-runtime.ts";

let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

const open = "<think>";
const close = "</think>";
const block = (body: string) => open + "\n" + body + "\n" + close;

describe("stripReasoning", () => {
  test("removes a block at the start of a line or after a role label and keeps the rest", () => {
    const text = "## Kept\n- [episode] Assistant: " + block("thought one\n## a heading inside") + "\nanswer\n\n" + block("thought two") + "\n## Also kept";
    const out = stripReasoning(text);
    expect(out).not.toContain("thought");
    expect(out).toContain("## Kept\n- [episode] Assistant: \nanswer");
    expect(out).toContain("## Also kept");
    expect(stripReasoning("<thinking>\nthought\n</thinking>ok")).toBe("ok");
  });

  test("handles reasoning that starts on the same line as its tag", () => {
    const closed = "Assistant: " + open + "first thought.\nmore thought\n" + close + "\n\nanswer";
    expect(stripReasoning(closed)).toBe("Assistant: \n\nanswer");
    expect(stripReasoning("- [episode] Assistant: " + open + "cut thought\nstill thought\n- [scent] keep")).toBe("- [episode] Assistant: \n- [scent] keep");
    const json = JSON.stringify({ content: "User: hi\nAssistant: " + open + "thought\nmore thought" + close + "answer" });
    expect(JSON.parse(stripReasoning(json))).toEqual({ content: "User: hi\nAssistant: answer" });
  });

  test("a checklist inside reasoning does not end the block", () => {
    expect(stripReasoning("Assistant: " + block("plan\n- [x] done thought\n- [ ] open thought") + "\nanswer")).toBe("Assistant: \nanswer");
  });

  test("space after the tag, text after the closing tag and a cut block on the tag line", () => {
    expect(stripReasoning(open + " \nthought\n" + close)).toBe("");
    expect(stripReasoning(open + "\nthought" + close + "answer\nrest")).toBe("answer\nrest");
    expect(stripReasoning(open + "cut thought\nmore thought\n## Kept")).toBe("\n## Kept");
    expect(stripReasoning("Assistant: <thinking>thought</thinking>ok\nnext line")).toBe("Assistant: ok\nnext line");
    const json = JSON.stringify({ content: open + " \nthought" + close + "answer" });
    expect(JSON.parse(stripReasoning(json))).toEqual({ content: "answer" });
  });

  test("a stray closing tag in a sentence does not reach back over a speaker or heading", () => {
    expect(stripReasoning("Assistant: " + block("thought").replace("\n" + close, "") + "\nUser: hi\nsome answer " + close + " tail"))
      .toBe("Assistant: \nUser: hi\nsome answer " + close + " tail");
    expect(stripReasoning(open + "\nthought\n## Kept\nprose " + close + " tail")).toBe("\n## Kept\nprose " + close + " tail");
    // A tag that starts a line but has text after it is not "on its own line".
    expect(stripReasoning("Assistant: " + open + "\nthought cut\n## Kept section\nkeep this line\n" + close + " tail"))
      .toBe("Assistant: \n## Kept section\nkeep this line\n" + close + " tail");
  });

  test("a closed block with Windows line endings is removed whole", () => {
    const crlf = ["Assistant: " + open, "thought", "## heading inside", "more thought", close, "answer"].join("\r\n");
    expect(stripReasoning(crlf)).toBe("Assistant: \r\nanswer");
  });

  test("leaves a tag mentioned in prose alone", () => {
    const text = "The " + open + " tag and " + close + " are stripped by the filter.\n## Next";
    expect(stripReasoning(text)).toBe(text);
    const atStart = open + " is the tag we strip.\n## Kept\nIt closes with " + close + " here.";
    expect(stripReasoning(atStart)).toBe(atStart);
  });

  test("an unclosed block ends at its own entry and never takes the next one with it", () => {
    const text = "- [episode] Assistant: " + open + "\ncut off thought\n- [scent] keep me\n- [ring] " + "User: hi\nAssistant: " + block("thought two") + "\n## Kept";
    const out = stripReasoning(text);
    expect(out).not.toContain("thought");
    expect(out).toContain("- [scent] keep me");
    expect(out).toContain("## Kept");
  });

  test("handles a block inside a JSON string without breaking the JSON", () => {
    const closed = JSON.stringify({ content: block("thought") + "answer", other: "kept" });
    const cut = JSON.stringify([{ content: open + "\ntruncated thought" }, { content: "kept" }]);
    for (const json of [closed, cut]) {
      const out = stripReasoning(json);
      expect(out).not.toContain("thought");
      expect(out).toContain("kept");
      expect(() => JSON.parse(out)).not.toThrow();
    }
  });

  test("removes closed reasoning after whitespace and CRLF", () => {
    expect(stripReasoning("Assistant: <think> \r\nthought\r\n</think>\r\nanswer")).toBe("Assistant: \r\nanswer");
  });

  test("removes a memory-shaped list inside a closed block", () => {
    expect(stripReasoning("Assistant: <think>\nplan\n- [scent] keep\nmore\n</think>\nanswer")).toBe("Assistant: \nanswer");
  });

  test("a block cut off inside a list entry does not take later entries up to a stray closing tag", () => {
    expect(stripReasoning("- [episode] Assistant: <think>\ncut off\n- [scent] keep\nother text\n</think>\nanswer"))
      .toBe("- [episode] Assistant: \n- [scent] keep\nother text\n</think>\nanswer");
    expect(stripReasoning("- [episode] Assistant: <think>\nplan\nmore\n</think>\nanswer")).toBe("- [episode] Assistant: \nanswer");
  });

  test("removes reasoning after lowercase and bold role labels", () => {
    for (const label of ["assistant:", "**Assistant:**", "**human:**", "USER:"]) {
      expect(stripReasoning(label + " <think>\nthought\n</think>\nanswer")).toBe(label + " \nanswer");
    }
  });

  test("lowercase role text inside reasoning does not truncate an inline closed block", () => {
    for (const label of ["user:", "assistant:", "human:"]) {
      expect(stripReasoning("Assistant: <think>\nnotes\n" + label + " wants a short reply\nso keep it short</think>\nanswer")).toBe("Assistant: \nanswer");
    }
  });

  test("preserves CRLF before a heading after truncated reasoning", () => {
    expect(stripReasoning("Assistant: <think>\r\nthought\r\n## Kept")).toBe("Assistant: \r\n## Kept");
  });

  test("walks recall results without changing their shape", () => {
    expect(stripReasoningDeep({ results: [{ content: block("thought") + "answer", score: 1, tags: ["x"] }], none: null }))
      .toEqual({ results: [{ content: "answer", score: 1, tags: ["x"] }], none: null });
  });
});

test("join, recall and direct recall of a tenant return no reasoning blocks, and a forged session stays unauthorized", async () => {
  root = mkdtempSync(join(tmpdir(), "strip-reasoning-"));
  const reasoning = block("thought");
  const port: RemoteContinuityPort = {
    compile: async (input) => ({
      projection: {
        prompt: "## Soul\nAssistant: " + reasoning + "\nkept", promptStaticHash: "h", kernelVersion: "kernel",
        cartridgeVersions: {}, substrateViewVersion: "view", readScopes: ["episode"], writeScopes: [],
        proposalScopes: [], declaredSubstrateScopes: ["episodic_memory"], scopeDeclarationStatus: "implemented",
      },
      grant: {
        grantId: "g", identity: "eli", surfaceId: input.surfaceId, projectionId: "p", stateHash: "state",
        writeScopes: [], readScopes: ["episode"], declaredSubstrateScopes: ["episodic_memory"],
        scopeDeclarationStatus: "implemented", issuedAt: 1, expiresAt: 10_000,
      },
    }),
    remember: async () => { throw new Error("unused"); },
    recall: async () => ({ results: [{ content: reasoning + "answer" }] }) as never,
    directRecall: async () => [{ source: "s", content: reasoning + "answer" }],
  };
  const runtime = new TenantIdentityRuntime({ dbPath: join(root, "runtime.db"), tenants: new Map([["eli", { continuity: port }]]), now: () => 1_000 });
  const joined = await runtime.join("eli", { clientId: "c", surfaceId: "codex", message: "hello" });
  expect(joined.projection).toBe("## Soul\nAssistant: \nkept");
  const session = { leaseId: joined.leaseId, clientId: "c", sessionToken: joined.sessionToken, stateHash: joined.stateHash };
  expect(JSON.stringify(await runtime.recall({ ...session, query: "q", substrateScope: "episodic_memory" }))).not.toContain("thought");
  expect(await runtime.directRecall({ ...session, query: "q" })).toEqual([{ source: "s", content: "answer" }]);
  // Unauthorized callers are still refused: a forged session token reads nothing, filtered or not.
  const forged = { ...session, sessionToken: "forged", query: "q" };
  await expect(runtime.recall({ ...forged, substrateScope: "episodic_memory" })).rejects.toThrow("unavailable");
  await expect(runtime.directRecall(forged)).rejects.toThrow("unavailable");
  runtime.close();
});
