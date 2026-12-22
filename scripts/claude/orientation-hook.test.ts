import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runHook, type HookDeps } from "./identity-client.ts";
import { committedOrientation, ORIENTATION_BUDGET_CHARS, type OrientationSource } from "./orientation.ts";
import { observedFreshness } from "./orientation-freshness.ts";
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
    orientation: committedOrientation(),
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

  test("a prompt naming several projects stays within the orientation budget, whole entries only", async () => {
    const out = text(await runHook({ prompt: "compare anima, orca, colony-mesh and garden-hub", session_id: "budget-session" }, deps({
      dedup: { directory: directory() },
    })));
    const marker = "PROJECT ORIENTATION";
    expect(out).toContain(marker);
    const head = out.slice(out.indexOf(marker));
    expect(head.length).toBeLessThanOrEqual(ORIENTATION_BUDGET_CHARS + marker.length + 24);
    // Whatever fit is delivered whole, never cut before its live-state boundary.
    const injected = head.split("\n\n").filter((block) => block.includes("Orientation: "));
    expect(injected.length).toBeGreaterThan(0);
    for (const block of injected) {
      expect(block).toMatch(/Live state:/);
      expect(block).toMatch(/\(source: .*@ \d{4}-\d{2}-\d{2}\)/);
    }
  });

  test("single project, then a multi-project turn, does not repeat the already-delivered head", async () => {
    const session_id = "repeat-session";
    const dedup = { directory: directory() };
    const first = text(await runHook({ prompt: "orca", session_id }, deps({ dedup })));
    expect(first).toContain("Orientation: orca");
    // A later turn names anima too; the budget shifts, so anima's rendered share
    // differs. Orca is already delivered by its stable key and must not repeat.
    const second = text(await runHook({ prompt: "compare anima and orca", session_id }, deps({ dedup })));
    expect(second).not.toContain("Orientation: orca");
    expect(second).toContain("Orientation: anima");
  });

  test("changed canonical content is injected again under the same session", async () => {
    const dedup = { directory: directory() };
    const changed: OrientationSource = {
      heads: () => [{ project: "orca", key: "orientation:v1:orca:changed", text: "Orientation: orca\nA changed fact.\n(source: rfcclub/anima openspec/changes @ 2026-12-10)" }],
    };
    expect(text(await runHook({ prompt: "orca", session_id: "changed-session" }, deps({ dedup })))).toContain("@ 2026-12-09");
    expect(text(await runHook({ prompt: "orca", session_id: "changed-session" }, deps({ dedup, orientation: changed })))).toContain("A changed fact.");
  });

  test("an orientation dropped by the sensitive guard is not marked delivered and is retried", async () => {
    const dedup = { directory: directory() };
    const sensitive: OrientationSource = { heads: () => [{ project: "orca", key: "orientation:v1:orca:a", text: "Orientation: orca\nsecret-topic body" }] };
    expect(text(await runHook({ prompt: "orca", session_id: "guard-session" }, deps({ dedup, orientation: sensitive })))).toBe("");
    const clean: OrientationSource = { heads: () => [{ project: "orca", key: "orientation:v1:orca:a", text: "Orientation: orca\nclean body" }] };
    expect(text(await runHook({ prompt: "orca", session_id: "guard-session" }, deps({ dedup, orientation: clean })))).toContain("clean body");
  });

  test("a deferred (over-budget) orientation is not delivered and stays eligible on a later turn", async () => {
    const session_id = "defer-session";
    const dedup = { directory: directory() };
    const crowded = text(await runHook({ prompt: "anima orca garden-hub colony-mesh", session_id }, deps({ dedup })));
    expect(crowded).not.toContain("Orientation: garden-hub");
    // A later turn naming only garden-hub delivers it whole.
    const later = text(await runHook({ prompt: "garden-hub", session_id }, deps({ dedup })));
    expect(later).toContain("Orientation: garden-hub");
    expect(later).toMatch(/Live state:/);
  });

  test("repeating the same multi-project prompt skips already-delivered heads before spending budget and delivers deferred ones", async () => {
    const session_id = "repeat-crowded-session";
    const dedup = { directory: directory() };
    const prompt = "compare anima, orca, colony-mesh and garden-hub";
    const first = text(await runHook({ prompt, session_id }, deps({ dedup })));
    expect(first).toContain("Orientation: anima");
    expect(first).toContain("Orientation: orca");
    expect(first).not.toContain("Orientation: colony-mesh");
    expect(first).not.toContain("Orientation: garden-hub");

    const second = text(await runHook({ prompt, session_id }, deps({ dedup })));
    expect(second).not.toContain("Orientation: anima");
    expect(second).not.toContain("Orientation: orca");
    expect(second).toContain("Orientation: colony-mesh");
    expect(second).not.toContain("Orientation: garden-hub");
    expect(second).toMatch(/Live state:/);

    const third = text(await runHook({ prompt, session_id }, deps({ dedup })));
    expect(third).not.toContain("Orientation: anima");
    expect(third).not.toContain("Orientation: orca");
    expect(third).not.toContain("Orientation: colony-mesh");
    expect(third).toContain("Orientation: garden-hub");
    expect(third).toMatch(/Live state:/);

    const fourth = text(await runHook({ prompt, session_id }, deps({ dedup })));
    expect(fourth).toBe("");
  });

  test("a custom orientation budget defers over-budget heads and delivers them on a repeat prompt", async () => {
    const session_id = "custom-budget-repeat";
    const dedup = { directory: directory() };
    const orientation = committedOrientation({ budgetChars: 900 });
    const first = text(await runHook({ prompt: "anima orca", session_id }, deps({ dedup, orientation })));
    expect(first).toContain("Orientation: anima");
    expect(first).not.toContain("Orientation: orca");

    const second = text(await runHook({ prompt: "anima orca", session_id }, deps({ dedup, orientation })));
    expect(second).not.toContain("Orientation: anima");
    expect(second).toContain("Orientation: orca");

    expect(text(await runHook({ prompt: "anima orca", session_id }, deps({ dedup, orientation })))).toBe("");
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

  test("a known-stale local source is marked STALE by the production freshness resolver", async () => {
    // The production hook resolves freshness from a local checkout. A source newer
    // than the recorded date must surface as STALE in the text actually injected.
    const orientation = committedOrientation({
      freshness: observedFreshness({
        roots: [],
        checkout: (repository) => (repository === "anima" ? "/checkout/anima" : undefined),
        sourceDate: () => "2999-01-01",
      }),
    });
    const out = text(await runHook({ prompt: "anima", session_id: "observed-stale" }, deps({ dedup: { directory: directory() }, orientation })));
    expect(out).toContain("Orientation: anima");
    expect(out).toContain("STALE");
  });

  test("an unavailable source still fails open as not re-checked, never STALE", async () => {
    const orientation = committedOrientation({
      freshness: observedFreshness({ roots: [], checkout: () => undefined }),
    });
    const out = text(await runHook({ prompt: "anima", session_id: "observed-unknown" }, deps({ dedup: { directory: directory() }, orientation })));
    expect(out).toContain("Orientation: anima");
    expect(out).not.toContain("STALE");
    expect(out).toContain("search before relying");
  });

  test("a stale source is marked stale inside the injected text when freshness is observed", async () => {
    const orientation = committedOrientation({ freshness: () => "stale" });
    const out = text(await runHook({ prompt: "anima", session_id: "stale-session" }, deps({ dedup: { directory: directory() }, orientation })));
    expect(out).toContain("STALE");
  });
});
