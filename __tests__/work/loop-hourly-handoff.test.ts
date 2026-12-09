/**
 * The hourly, soft reminder on the loop adapter (rfcclub/anima#657): for every hour of cumulative work time the
 * worker is asked to commit on the work branch and to write the handoff note of what is done and what remains.
 * It is a reminder, not a hard stop: the session keeps going and the limit turns still write the note.
 *
 * The workspace is stubbed so this file needs no sandbox: only the loop's prompt text is under test here.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../../src/memory/session-store";
import type { Provider, ProviderRequest, ProviderResponse } from "../../src/providers/interface";
import { SessionManager } from "../../src/session/manager";
import { loadWorkConfig } from "../../src/work/config";
import { handoffFileName } from "../../src/work/handoff-note";
import { captureLimitHandoff, readLimitHandoff } from "../../src/work/production";
import { createStopRecorder } from "../../src/work/stops";
import { createSessionExecutor, type ExecutorDeps } from "../../src/work/executor";
import type { Workspace } from "../../src/work/workspace";
import { WorkStore, type WorkRecord } from "../../src/work/store";

let dir: string;
let store: WorkStore;
let sessions: SessionStore;
let manager: SessionManager;
let work: WorkRecord;
let sessionId: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "work-hourly-handoff-")));
  store = WorkStore.open(":memory:", { rootBase: join(dir, "roots") });
  sessions = new SessionStore(join(dir, "sessions.db"));
  manager = new SessionManager({ store: sessions, maxTokens: 200_000 });
  work = store.createWork({ repo: "rfcclub/anima", issue: 657, approvedDigest: "d1d1d1d1d1d1", config: loadWorkConfig({}) }).work;
});
afterEach(() => { store.close(); sessions.close(); rmSync(dir, { recursive: true, force: true }); });

/** The prepared workspace of the work root, made on disk but never cloned: nothing here runs Git. */
async function stubPrepare(input: { root: string; branch: string }): Promise<Workspace> {
  const workspace: Workspace = {
    root: input.root, tree: join(input.root, "tree"), gitDir: join(input.root, "git"),
    tmp: join(input.root, "tmp"), home: join(input.root, "home"), branch: input.branch, created: false,
  };
  for (const path of [workspace.tree, workspace.tmp, workspace.home]) mkdirSync(path, { recursive: true });
  return workspace;
}

/** Answers with the next text, and records every request so the appended hints can be read. */
function provider(texts: string[]): Provider & { requests: ProviderRequest[] } {
  const requests: ProviderRequest[] = [];
  let i = 0;
  return {
    name: "agnes", requests,
    async query(request: ProviderRequest): Promise<ProviderResponse> {
      requests.push(request);
      return { message: { role: "assistant", content: texts[i++] ?? '<DONE reason="no more steps" />' } };
    },
  };
}

function setup(p: Provider, over: Partial<ExecutorDeps> = {}) {
  return createSessionExecutor({
    store, sessionStore: sessions, sessionManager: manager,
    createProvider: async () => p,
    loadIdentity: async () => ({ name: "finn", label: "Finn" }),
    issue: async () => ({ title: "Wind down hourly", body: "Ask for a commit and a note every hour." }),
    cloneSource: () => dir,
    perToolCallMs: 10_000,
    parentEnv: { PATH: process.env.PATH },
    handoffTurns: 0,
    prepare: stubPrepare,
    ...over,
  });
}

function run(executor: ReturnType<typeof setup>, over: { maxIterations?: number } = {}) {
  const reserved = store.reserveSession(work.workId, { jobId: "job-1", claimId: "claim-1" });
  if (!reserved.ok) throw new Error(reserved.reason);
  sessionId = reserved.session.sessionId;
  return executor.runSession({
    work: store.getWork(work.workId)!, session: reserved.session, maxIterations: over.maxIterations ?? 50,
    deadlineMs: reserved.deadlineMs, signal: new AbortController().signal, claim: { id: "claim-1", jobId: "job-1" }, kind: "start-work",
  });
}

/** Six ten-minute sessions: the seventh starts with 3,600,000 ms of cumulative work, so the hour is already spent. */
function spendAnHour(): void {
  const digest = "d1d1d1d1d1d1";
  store.recordPullRequest(work.workId, { number: 12, head: "a".repeat(40), url: "https://example.test/pull/12" });
  for (let i = 0; i < 6; i++) {
    const previous = store.reserveSession(work.workId, { jobId: `prior-${i}`, claimId: `prior-${i}` }, "loop");
    if (!previous.ok) throw new Error(previous.reason);
    store.closeSession(previous.session.sessionId, { stopCause: "deadline", iterations: 1, execMs: 600_000 });
  }
  const current = store.getWork(work.workId)!;
  if (current.approvedDigest !== digest) throw new Error("the work under test changed identity");
  work = current;
}

const textOf = (p: ReturnType<typeof provider>, n: number) => JSON.stringify(p.requests[n]?.messages ?? []);

test("the hourly reminder asks for a commit and a handoff note, and does not stop the work", async () => {
  spendAnHour();
  const p = provider(["working", "still working", '<DONE reason="stopped" />']);
  await run(setup(p));
  const hint = textOf(p, 0);
  expect(hint).toMatch(/hour of work/i);
  expect(hint).toMatch(/commit/i);
  // The note it asks for is the one the limit stop will capture, named by session.
  expect(hint).toMatch(/handoff note/i);
  // Named for the session that is running now, so a limit stop of this session captures exactly this note.
  expect(hint).toContain(`AGENT_HANDOFF_${sessionId}.md`);
  expect(hint).toMatch(/what is done/i);
  expect(hint).toMatch(/what remains/i);
  // A reminder, not a hard stop: the session goes on for its remaining turns.
  expect(hint).not.toMatch(/stop now|immediately|do not continue/i);
  expect(p.requests).toHaveLength(3);
});

test("every further hour of cumulative work asks again", async () => {
  spendAnHour();
  const first = provider(["working", '<DONE reason="stopped" />']);
  await run(setup(first));
  expect(textOf(first, 0)).toMatch(/hour of work/i);
  // A second hour is spent, so the next session opens on its own reminder rather than staying silent.
  const session = store.listSessions(work.workId).at(-1)!;
  store.closeSession(session.sessionId, { stopCause: "done", iterations: 1, execMs: 3_600_000 });
  work = store.getWork(work.workId)!;
  const second = provider(["working", '<DONE reason="stopped" />']);
  await run(setup(second));
  expect(textOf(second, 0)).toMatch(/hour of work/i);
  expect(textOf(second, 0)).toContain("AGENT_HANDOFF_");
});

test("no hourly reminder is offered before an hour of cumulative work has passed", async () => {
  const p = provider(["working", '<DONE reason="stopped" />']);
  await run(setup(p));
  expect(textOf(p, 0)).not.toMatch(/hour of work/i);
  expect(textOf(p, 1)).not.toMatch(/hour of work/i);
});

/** One prior session of 3,590,000 ms: the next session needs only 10,000 ms more before the hour is spent. */
function almostAnHour(): void {
  store.recordPullRequest(work.workId, { number: 12, head: "a".repeat(40), url: "https://example.test/pull/12" });
  const previous = store.reserveSession(work.workId, { jobId: "prior", claimId: "prior" }, "loop");
  if (!previous.ok) throw new Error(previous.reason);
  store.closeSession(previous.session.sessionId, { stopCause: "deadline", iterations: 1, execMs: 3_590_000 });
  work = store.getWork(work.workId)!;
}

test("the hourly reminder survives a turn that is also told the session limit, with handoff turns disabled", async () => {
  almostAnHour();
  const p = provider(["working", "still working", '<DONE reason="stopped" />']);
  // Each turn spends 500,000 ms: the first hint sees neither notice, the second crosses both the hour and the deadline.
  await run(setup(p, { now: () => 1_000 + p.requests.length * 500_000 }));
  const overlapped = textOf(p, 1);
  expect(overlapped).toMatch(/nearly out of time/i);
  // The hourly instruction is delivered on the same turn, not consumed unseen.
  expect(overlapped).toMatch(/hour of work/i);
  expect(overlapped).toContain(`AGENT_HANDOFF_${sessionId}.md`);
  expect(overlapped).toMatch(/what is done/i);
  expect(overlapped).toMatch(/what remains/i);
  // Without handoff turns there are no separate turns to promise: the limit text says the session stops.
  expect(overlapped).not.toMatch(/separate turns/i);
  expect(overlapped).toMatch(/session stops/i);
  // It is delivered once, not repeated on the next turn (the earlier turn is still in the conversation).
  const later = JSON.stringify(p.requests[2]?.messages.at(-1) ?? "");
  expect(later.match(/hour of work/gi) ?? []).toHaveLength(0);
});

test("with handoff turns the limit notice says the separate turns are coming", async () => {
  const p = provider(["working", '<DONE reason="stopped" />']);
  // No sandbox is needed: the handoff turns only answer text here, and the note is never written.
  await run(setup(p, { handoffTurns: 10, now: () => 1_000 + p.requests.length * 10_000_000 }));
  const limit = textOf(p, 1);
  expect(limit).toMatch(/nearly out of time/i);
  expect(limit).toMatch(/separate turns to write the handoff note/i);
});

test("a loop limit stop with a note makes the next session's task carry that note", async () => {
  const noteText = "Done: parser. Next: run the tests. Blocked: none.";
  const first = provider(['<DONE reason="stopped" />']);
  const firstResult = await run(setup(first));
  expect(firstResult.stopCause).toBe("done");
  // The worker leaves its note in the work's scratch directory, as the hourly reminder asks it to.
  const root = store.getWork(work.workId)!.root;
  writeFileSync(join(root, "tmp", handoffFileName(sessionId)), noteText);
  // The consumer records the stop as the loop adapter's; a trusted, proven limit stop captures the note.
  store.closeSession(sessionId, { stopCause: "deadline", iterations: 1, execMs: 600_000 });
  const session = store.listSessions(work.workId).find((s) => s.sessionId === sessionId)!;
  const stop = createStopRecorder({ store, read: (_tree, argv) => (argv[0] === "rev-parse" ? "a".repeat(40) : "") })({
    work: store.getWork(work.workId)!, session, adapter: "loop", stopCause: "deadline",
    cessation: "proven", leaseHeld: true, generationCurrent: true,
  });
  captureLimitHandoff(store, work, stop);
  expect(readLimitHandoff(store, work)?.text).toBe(noteText);
  work = store.getWork(work.workId)!;
  // The next session, on the loop adapter, starts from the note, as untrusted task data.
  const next = provider(['<DONE reason="continued" />']);
  await run(setup(next, { readHandoff: (current: WorkRecord) => readLimitHandoff(store, current) }));
  const goal = textOf(next, 0);
  expect(goal).toContain(noteText);
  expect(goal).toMatch(/untrusted/i);
});
