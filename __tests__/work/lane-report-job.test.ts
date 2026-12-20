/**
 * work-lane-telemetry (rfcclub/anima#715): the scheduled owner report. The same windowed report the CLI and the API
 * serve goes out once a day on the fleet's wall-clock gate; a missing slot does not send, a delivery failure is
 * logged and never thrown, and a restarted process does not send twice for the same day.
 */

import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkStore, type SessionTelemetry } from "../../src/work/store";
import { loadWorkConfig } from "../../src/work/config";
import { runLaneReportIfDue } from "../../src/work/lane-report-job";

const DIGEST = "d1d1d1d1d1d1";
const WORK = "wabc1234ef0";
const AT_9 = new Date(2026, 5, 1, 9, 5);
const AT_NOON = new Date(2026, 5, 1, 12, 5);

let root: string;
let dbPath: string;
let markerPath: string;
let store: WorkStore;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "work-lane-report-")));
  dbPath = join(root, "work.db");
  markerPath = join(root, "staging", ".work-lane-report.json");
  store = WorkStore.open(dbPath, { rootBase: root, now: () => AT_9.getTime() });
});
afterEach(() => {
  if (store) { try { store.close(); } catch { /* already closed */ } }
});

function seedSession(adapter: string, author = "finn"): void {
  const work = store.createWork({ repo: "rfcclub/anima", issue: 7, approvedDigest: DIGEST, config: loadWorkConfig({ author }), workId: WORK }).work;
  const reserved = store.reserveSession(work.workId, { jobId: "j", claimId: `c${Math.random()}` }, adapter);
  if (!reserved.ok) throw new Error(reserved.reason);
  store.closeSession(reserved.session.sessionId, { iterations: 1, execMs: 1, stopCause: "done" });
  const record: SessionTelemetry = {
    sessionId: reserved.session.sessionId, workId: work.workId, no: 1, author, adapter, model: "agnes-3.0-flash",
    kind: "start-work", at: AT_9.toISOString(), wallMs: 60_000, modelMs: 1000, modelCalls: 2,
    inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01, iterations: 1,
    stopCause: "done", commits: 1, filesChanged: 1, testsRun: null, testsPassed: null, openedPr: false, updatedPr: false,
  };
  expect(store.recordSessionTelemetry(record)).toBe(true);
}

test("at its hour the report is sent with the stored aggregates, once per day", async () => {
  seedSession("loop");
  const sent: string[] = [];
  const logs: string[] = [];
  const deps = { dbPath, markerPath, send: async (text: string) => { sent.push(text); }, now: AT_9, log: (level: string, message: string) => logs.push(`${level} ${message}`) };

  expect(await runLaneReportIfDue(deps)).toBe(true);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("work lane telemetry");
  expect(sent[0]).toContain("loop: 1 session(s) on 1 work(s)");
  expect(logs).toContain("info work lane report sent to the owner");

  // A poll in the same hour, and a fresh process reading the same marker, do not send again.
  expect(await runLaneReportIfDue(deps)).toBe(false);
  expect(sent).toHaveLength(1);
});

test("a report the sender kept local is not logged or returned as delivered", async () => {
  seedSession("loop");
  const logs: string[] = [];
  const done = await runLaneReportIfDue({ dbPath, markerPath, send: async () => false, now: AT_9, log: (level: string, message: string) => logs.push(`${level} ${message}`) });
  expect(done).toBe(false);
  expect(logs).not.toContain("info work lane report sent to the owner");
});

test("outside its hour nothing is sent", async () => {
  seedSession("loop");
  const sent: string[] = [];
  expect(await runLaneReportIfDue({ dbPath, markerPath, send: async (text) => { sent.push(text); }, now: AT_NOON })).toBe(false);
  expect(sent).toEqual([]);
});

test("a delivery failure is logged and never thrown into the runtime", async () => {
  seedSession("loop");
  const logs: string[] = [];
  const sent = await runLaneReportIfDue({
    dbPath, markerPath, now: AT_9, send: async () => { throw new Error("mesh send failed (500)"); },
    log: (level, message) => logs.push(`${level} ${message}`),
  });
  expect(sent).toBe(false);
  expect(logs.some((line) => line.startsWith("error work lane report could not be sent"))).toBe(true);
});

test("a lane with nothing recorded sends an empty report, never an error", async () => {
  const sent: string[] = [];
  expect(await runLaneReportIfDue({ dbPath, markerPath, now: AT_9, send: async (text) => { sent.push(text); } })).toBe(true);
  expect(sent[0]).toContain("(no sessions)");
});
