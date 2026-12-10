import { describe, expect, test, vi } from "bun:test";
import type { SessionRecord, SessionStore } from "./session-store";
import { rotateTalkSession, DEFAULT_TALK_ROTATE_AGE_MS, DEFAULT_TALK_ROTATE_TURNS } from "./rotate-talk-session";

function makeSession(id: string, agent: string, started: string, ended: string | null = null): SessionRecord {
  return { id, agent, channel: "talk", started, ended, cacheReadTokens: 0, cacheWriteTokens: 0 };
}

describe("rotateTalkSession", () => {
  test("reuses the open session when within limits", async () => {
    const store = new FakeStore();
    const session = store.createSession("agent", "talk");
    const logs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
    const result = await rotateTalkSession({
      store,
      agent: "agent",
      onEnd: vi.fn(),
      log: (level, msg, fields) => logs.push({ level, msg, fields }),
    });
    expect(result.rotated).toBeFalse();
    expect(result.session?.id).toBe(session.id);
    expect(logs.filter(l => l.msg === "talk session rotated").length).toBe(0);
  });

  test("rotates when the session is older than the age limit", async () => {
    const store = new FakeStore();
    const session = store.createSession("agent", "talk");
    const startedAt = new Date(Date.now() - DEFAULT_TALK_ROTATE_AGE_MS - 1000).toISOString();
    store.updateSessionStarted(session.id, startedAt);
    const onEnd = vi.fn().mockResolvedValue("complete");
    const logs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
    const result = await rotateTalkSession({
      store,
      agent: "agent",
      onEnd,
      log: (level, msg, fields) => logs.push({ level, msg, fields }),
    });
    expect(result.rotated).toBeTrue();
    expect(result.reason).toBe("age");
    expect(result.previousSessionId).toBe(session.id);
    expect(result.session?.id).not.toBe(session.id);
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(onEnd).toHaveBeenCalledWith(session.id, "agent");
    const rotatedLog = logs.find(l => l.msg === "talk session rotated");
    expect(rotatedLog).toBeDefined();
    expect(rotatedLog?.fields).toMatchObject({ agent: "agent", previousSessionId: session.id, reason: "age" });
  });

  test("rotates when the session has more turns than the turn limit", async () => {
    const store = new FakeStore();
    const session = store.createSession("agent", "talk");
    for (let i = 0; i < DEFAULT_TALK_ROTATE_TURNS + 1; i++) {
      store.addTurn(session.id, "user", "turn");
    }
    const onEnd = vi.fn().mockResolvedValue("complete");
    const logs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
    const result = await rotateTalkSession({
      store,
      agent: "agent",
      onEnd,
      log: (level, msg, fields) => logs.push({ level, msg, fields }),
    });
    expect(result.rotated).toBeTrue();
    expect(result.reason).toBe("turns");
    expect(result.previousSessionId).toBe(session.id);
    expect(onEnd).toHaveBeenCalledTimes(1);
    const rotatedLog = logs.find(l => l.msg === "talk session rotated");
    expect(rotatedLog).toBeDefined();
    expect(rotatedLog?.fields?.reason).toBe("turns");
  });
});

class FakeStore implements SessionStore {
  sessions: SessionRecord[] = [];
  turns: Array<{ id: number; sessionId: string; role: "user" | "assistant"; content: string; ts: string; deleted: number }> = [];
  rotationClaims = new Map<string, { token: string; at: string }>();
  summaryWriteClaims = new Map<string, { state: string; token: string | null; claimed_at: string }>();
  nextTurnId = 1;

  createSession(agent: string, channel: string): SessionRecord {
    const id = `session-${this.sessions.length + 1}`;
    const session = makeSession(id, agent, new Date().toISOString());
    this.sessions.push(session);
    return session;
  }

  updateSessionStarted(id: string, started: string) {
    const s = this.sessions.find(s => s.id === id);
    if (s) s.started = started;
  }

  addTurn(sessionId: string, role: "user" | "assistant", content: string) {
    this.turns.push({
      id: this.nextTurnId++,
      sessionId,
      role,
      content,
      ts: new Date().toISOString(),
      deleted: 0,
    });
  }

  getLatestSession(agent: string, channel: string): SessionRecord | undefined {
    return [...this.sessions].reverse().find(s => s.agent === agent && s.channel === channel && !s.ended);
  }

  getSession(id: string): SessionRecord | undefined {
    return this.sessions.find(s => s.id === id);
  }

  getOpenSessions(agent: string): SessionRecord[] {
    return this.sessions.filter(s => s.agent === agent && !s.ended);
  }

  getTurns(sessionId: string) {
    return this.turns.filter(t => t.sessionId === sessionId && !t.deleted).sort((a, b) => a.id - b.id);
  }

  countTurns(sessionId: string): number {
    return this.getTurns(sessionId).length;
  }

  sessionActivity(sessionId: string) {
    const turns = this.getTurns(sessionId);
    const lastTurnId = turns.length ? turns[turns.length - 1]!.id : 0;
    return { lastTurnId, foregroundVersion: 0, foregroundCount: 0 };
  }

  ensureMainBranch(sessionId: string) {}
  beginForegroundTurn(sessionId: string) {}
  claimSessionRotation(sessionId: string, lastTurnId: number, foregroundVersion: number, token: string, staleBefore: string): boolean {
    const existing = this.rotationClaims.get(sessionId);
    if (existing && existing.at > staleBefore) return false;
    this.rotationClaims.set(sessionId, { token, at: new Date().toISOString() });
    return true;
  }
  renewSessionRotation(sessionId: string, token: string): boolean {
    const existing = this.rotationClaims.get(sessionId);
    if (!existing || existing.token !== token) return false;
    existing.at = new Date().toISOString();
    return true;
  }
  releaseSessionRotation(sessionId: string, token: string) {
    const existing = this.rotationClaims.get(sessionId);
    if (existing && existing.token === token) this.rotationClaims.delete(sessionId);
  }
  sessionRotationState(sessionId: string) {
    return this.rotationClaims.get(sessionId) ?? null;
  }
  endClaimedSession(sessionId: string, token: string, lastTurnId: number, foregroundVersion: number): boolean {
    const claim = this.rotationClaims.get(sessionId);
    if (!claim || claim.token !== token) return false;
    const session = this.getSession(sessionId);
    if (!session || session.ended) return false;
    session.ended = new Date().toISOString();
    this.rotationClaims.delete(sessionId);
    return true;
  }
  openTalkSuccessor(agent: string, previousId: string): SessionRecord {
    const previous = this.getSession(previousId);
    const session = makeSession(`session-${this.sessions.length + 1}`, agent, new Date().toISOString());
    this.sessions.push(session);
    return session;
  }
  claimWriteClaimed(summaryKey: string, sessionId: string, lastTurnId: number, token: string, staleBefore: string): "claimed" | "done" | "busy" {
    const existing = this.summaryWriteClaims.get(summaryKey);
    if (existing?.state === "done") return "done";
    if (existing?.state === "claiming" && existing.claimed_at > staleBefore) return "busy";
    this.summaryWriteClaims.set(summaryKey, { state: "claiming", token, claimed_at: new Date().toISOString() });
    return "claimed";
  }
  renewSummaryWrite(summaryKey: string, token: string): boolean {
    const existing = this.summaryWriteClaims.get(summaryKey);
    if (!existing || existing.token !== token || existing.state !== "claiming") return false;
    existing.claimed_at = new Date().toISOString();
    return true;
  }
  completeSummaryWrite(summaryKey: string, token: string): boolean {
    const existing = this.summaryWriteClaims.get(summaryKey);
    if (!existing || existing.token !== token || existing.state !== "claiming") return false;
    existing.state = "done";
    return true;
  }
  releaseSummaryWrite(summaryKey: string, token: string) {
    const existing = this.summaryWriteClaims.get(summaryKey);
    if (existing && existing.token === token && existing.state === "claiming") {
      this.summaryWriteClaims.delete(summaryKey);
    }
  }
  // Unused in this test
  getOrCreateMainBranch(sessionId: string) { return 1; }
  getActiveBranch(sessionId: string) { return 1; }
  switchBranch(sessionId: string, branchId: number) {}
  createBranch(sessionId: string, name: string, parentBranchId: number | null, forkFromTurnId: number | null) { return 1; }
  listBranches(sessionId: string) { return []; }
  getTurn(turnId: number) { return null; }
  appendTurn(sessionId: string, role: "user" | "assistant", content: string, branchId?: number) { return 0; }
  deleteTurn(turnId: number) {}
  restoreTurn(turnId: number) {}
  sessionRotationClaim(sessionId: string) { return this.rotationClaims.get(sessionId)?.token ?? null; }
  claimSummaryWrite(summaryKey: string, sessionId: string, lastTurnId: number, token: string, staleBefore: string): "claimed" | "done" | "busy" {
    return this.claimWriteClaimed(summaryKey, sessionId, lastTurnId, token, staleBefore);
  }
  waitForSummaryClaim() { return "claimed"; }
}
