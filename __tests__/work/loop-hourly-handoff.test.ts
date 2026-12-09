/**
 * The hourly, soft reminder on the loop adapter (rfcclub/anima#657): for every hour of cumulative work time the
 * worker is asked to commit on the work branch and to write the handoff note of what is done and what remains.
 * It is a reminder, not a hard stop: the session keeps going and the limit turns still write the note.
 *
 * The workspace is stubbed so this file needs no sandbox: only the loop's prompt text is under test here.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../../src/memory/session-store";
import type { Provider, ProviderRequest, ProviderResponse } from "../../src/providers/interface";
import { SessionManager } from "../../src/session/manager";
import { loadWorkConfig } from "../../src/work/config";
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
