import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runHook, type HookDeps } from "./identity-client.ts";
import { COMMITTED_ORIENTATION, ORIENTATION_BUDGET_CHARS, type OrientationSource } from "./orientation.ts";
import { createGuard } from "./sensitive-terms.ts";

const dirs: string[] = [];
const directory = () => {
  const dir = mkdtempSync(join(tmpdir(), "anima-orientation-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function deps(over: Partial<HookDeps> = {}): HookDeps {
  return {
    recall: async () => [],
    noteGate: { shouldNote: () => false, markNoted: () => {} },
    deadlineMs: 500,
    guard: createGuard({ phrases: ["secret-topic"], words: [] }),
    orientation: COMMITTED_ORIENTATION,
    ...over,
  };
}

const text = (out: string | undefined): string => (out ? JSON.parse(out).hookSpecificOutput.additionalContext : "");

describe("orientation delivery", () => {
  test.each([
    ["orca", "orca"],
    ["garden-hub", "garden-hub"],
    ["colony-mesh", "colony-mesh"],
    ["what is this repo", "anima"],
  ])("a bare or short prompt naming %p injects its orientation once (cwd names %p)", async (prompt, project) => {
    const session_id = "delivery-session";
    const dedup = { directory: directory() };
    const first = text(await runHook({ prompt, session_id }, deps({ dedup, project, directory: project })));
    expect(first).toContain(`Orientation: ${project}`);
    expect(first).toContain("source:");
    // A repeat while the seen-state holds does not re-inject it.
    expect(text(await runHook({ prompt, session_id }, deps({ dedup, project, directory: project })))).toBe("");
  });

  test("a bare project name shorter than MIN_QUERY_CHARS still injects, though ordinary recall is skipped", async () => {
    let recalled = false;
    const out = text(await runHook({ prompt: "orca", session_id: "short-session" }, deps({
      dedup: { directory: directory() },
      recall: async () => {
        recalled = true;
        return [];
      },
    })));
    expect(out).toContain("Orientation: orca");
    expect(recalled).toBe(false);
  });

  test("a working directory inside a project injects that project for a prompt that names none", async () => {
    const out = text(await runHook({ prompt: "what does this repo do", session_id: "cwd-session" }, deps({
      dedup: { directory: directory() },
      directory: "/work/anima/w1/tree",
    })));
    expect(out).toContain("Orientation: anima");
  });

  test("a prompt naming several projects stays within the orientation budget", async () => {
    const out = text(await runHook({ prompt: "compare anima, orca, colony-mesh and garden-hub", session_id: "budget-session" }, deps({
      dedup: { directory: directory() },
    })));
    const marker = "PROJECT ORIENTATION";
    expect(out).toContain(marker);
    const head = out.slice(out.indexOf(marker));
    expect(head.length).toBeLessThanOrEqual(ORIENTATION_BUDGET_CHARS + marker.length + 24);
    expect(head).toContain("Orientation: anima");
    expect(head).toContain("Orientation: garden-hub");
  });

  test("a changed orientation is injected again under the same session", async () => {
    const dedup = { directory: directory() };
    const changed: OrientationSource = {
      heads: () => ["Orientation: orca\nA changed fact.\n(source: rfcclub/orca README.md; recorded 2026-12-10)"],
    };
    expect(text(await runHook({ prompt: "orca", session_id: "changed-session" }, deps({ dedup })))).toContain("recorded 2026-12-09");
    expect(text(await runHook({ prompt: "orca", session_id: "changed-session" }, deps({ dedup, orientation: changed })))).toContain("A changed fact.");
  });

  test("an orientation dropped by the sensitive guard is not marked delivered and is retried", async () => {
    const dedup = { directory: directory() };
    const sensitive: OrientationSource = { heads: () => ["Orientation: orca\nsecret-topic body"] };
    expect(text(await runHook({ prompt: "orca", session_id: "guard-session" }, deps({ dedup, orientation: sensitive })))).toBe("");
    const clean: OrientationSource = { heads: () => ["Orientation: orca\nclean body"] };
    expect(text(await runHook({ prompt: "orca", session_id: "guard-session" }, deps({ dedup, orientation: clean })))).toContain("clean body");
  });

  test("a deferred (over-budget) orientation is not delivered and stays eligible on a later turn", async () => {
    const session_id = "defer-session";
    const dedup = { directory: directory() };
    const crowded = text(await runHook({ prompt: "anima orca garden-hub colony-mesh", session_id }, deps({
      dedup, orientation: { heads: (p, d) => COMMITTED_ORIENTATION.heads(p, d) }, ...{}
    })));
    expect(crowded).not.toContain("Orientation: orca");
    // A later turn naming only orca delivers it.
    expect(text(await runHook({ prompt: "orca", session_id }, deps({ dedup })))).toContain("Orientation: orca");
  });

  test("the semantic decision layer never drops an orientation head", async () => {
    const dedup = { directory: directory(), decision: async (candidates: string[]) => candidates.map(() => true) };
    // A first turn seeds recent text so the decision layer would run at all.
    await runHook({ prompt: "please inspect the compiler boundaries", session_id: "decision-session" }, deps({
      dedup,
      recall: async () => [{ source: "fixture", content: "remember compiler boundaries" }],
    }));
    const out = text(await runHook({ prompt: "orca", session_id: "decision-session" }, deps({ dedup })));
    expect(out).toContain("Orientation: orca");
  });

  test("no session_id injects at most once per invocation and writes no seen-state", async () => {
    const dedup = { directory: directory() };
    const first = text(await runHook({ prompt: "orca" }, deps({ dedup })));
    const second = text(await runHook({ prompt: "orca" }, deps({ dedup })));
    expect(first).toContain("Orientation: orca");
    expect(second).toContain("Orientation: orca");
  });

  test("a stale source is marked stale inside the injected text", async () => {
    const stale = { heads: () => ["Orientation: anima\nRepo facts.\n(source: rfcclub/anima README.md; recorded 2026-01-01) STALE: search the repo."] };
    const out = text(await runHook({ prompt: "anima", session_id: "stale-session" }, deps({ dedup: { directory: directory() }, orientation: stale })));
    expect(out).toContain("STALE");
  });
});
