import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  checkDailySlot,
  checkEveryNDaysSlot,
  checkWeeklySlot,
  fireDailyIfDue,
  fireEveryNDaysIfDue,
  fireWeeklyIfDue,
} from "./wall-clock-schedule";

// checkDailySlot / checkWeeklySlot / checkEveryNDaysSlot — pure decision logic, no I/O.

test("checkDailySlot fires when local hour matches and no prior fire today", () => {
  const now = new Date(2026, 8, 14, 23, 5); // Sep 14 2026, 23:05 local
  const result = checkDailySlot(now, 23, {});
  expect(result.shouldFire).toBe(true);
  expect(result.nextKey).toBe("2026-8-14");
});

test("checkDailySlot does not fire when local hour doesn't match", () => {
  const now = new Date(2026, 8, 14, 22, 59);
  const result = checkDailySlot(now, 23, {});
  expect(result.shouldFire).toBe(false);
});

test("checkDailySlot does not re-fire the same day even mid-hour polling", () => {
  const now = new Date(2026, 8, 14, 23, 40);
  const result = checkDailySlot(now, 23, { lastFiredKey: "2026-8-14" });
  expect(result.shouldFire).toBe(false);
});

test("checkDailySlot fires again the next day at the same hour", () => {
  const now = new Date(2026, 8, 15, 23, 5);
  const result = checkDailySlot(now, 23, { lastFiredKey: "2026-8-14" });
  expect(result.shouldFire).toBe(true);
  expect(result.nextKey).toBe("2026-8-15");
});

test("checkWeeklySlot fires only on the target day of week and hour", () => {
  // 2026-09-13 is a Sunday
  const sunday1am = new Date(2026, 8, 13, 1, 10);
  expect(checkWeeklySlot(sunday1am, 1, 0, {}).shouldFire).toBe(true);

  const monday1am = new Date(2026, 8, 14, 1, 10);
  expect(checkWeeklySlot(monday1am, 1, 0, {}).shouldFire).toBe(false);

  const sundayWrongHour = new Date(2026, 8, 13, 2, 10);
  expect(checkWeeklySlot(sundayWrongHour, 1, 0, {}).shouldFire).toBe(false);
});

test("checkWeeklySlot does not re-fire within the same day", () => {
  const sunday1am = new Date(2026, 8, 13, 1, 40);
  const result = checkWeeklySlot(sunday1am, 1, 0, { lastFiredKey: "2026-8-13" });
  expect(result.shouldFire).toBe(false);
});

test("checkEveryNDaysSlot fires at the target hour when there is no marker yet", () => {
  const firstWindow = new Date(2026, 8, 14, 3, 5);
  expect(checkEveryNDaysSlot(firstWindow, 3, 3, {}).shouldFire).toBe(true);
  expect(checkEveryNDaysSlot(firstWindow, 3, 3, {}).nextKey).toBe("2026-8-14");
});

test("checkEveryNDaysSlot fires only at the target hour", () => {
  const beforeWindow = new Date(2026, 8, 14, 2, 59);
  const afterWindow = new Date(2026, 8, 14, 4, 0);
  expect(checkEveryNDaysSlot(beforeWindow, 3, 3, {}).shouldFire).toBe(false);
  expect(checkEveryNDaysSlot(afterWindow, 3, 3, {}).shouldFire).toBe(false);
});

test("checkEveryNDaysSlot fires on day 0, not on day 1 or 2, and again on day 3", () => {
  const day0 = new Date(2026, 8, 14, 3, 5);
  const day1 = new Date(2026, 8, 15, 3, 5);
  const day2 = new Date(2026, 8, 16, 3, 5);
  const day3 = new Date(2026, 8, 17, 3, 5);
  const marker = { lastFiredKey: "2026-8-14" };

  expect(checkEveryNDaysSlot(day0, 3, 3, {}).shouldFire).toBe(true);
  expect(checkEveryNDaysSlot(day1, 3, 3, marker).shouldFire).toBe(false);
  expect(checkEveryNDaysSlot(day2, 3, 3, marker).shouldFire).toBe(false);
  const due = checkEveryNDaysSlot(day3, 3, 3, marker);
  expect(due.shouldFire).toBe(true);
  expect(due.nextKey).toBe("2026-8-17");
});

test("checkEveryNDaysSlot does not fire twice on the same day", () => {
  const laterInWindow = new Date(2026, 8, 14, 3, 40);
  const result = checkEveryNDaysSlot(laterInWindow, 3, 3, { lastFiredKey: "2026-8-14" });
  expect(result.shouldFire).toBe(false);
});

test("checkEveryNDaysSlot counts calendar days across a month boundary", () => {
  // Keys use `getMonth()`, so January is month 0 and February is month 1.
  const marker = { lastFiredKey: "2026-0-30" }; // Jan 30 2026
  const twoDaysLater = new Date(2026, 1, 1, 3, 5); // Feb 1 — 2 days
  const due = new Date(2026, 1, 2, 3, 5); // Feb 2 — 3 days

  expect(checkEveryNDaysSlot(twoDaysLater, 3, 3, marker).shouldFire).toBe(false);
  expect(checkEveryNDaysSlot(due, 3, 3, marker).shouldFire).toBe(true);
});

test("checkEveryNDaysSlot treats an unusable marker key as no marker", () => {
  const at3am = new Date(2026, 8, 14, 3, 5);
  expect(checkEveryNDaysSlot(at3am, 3, 3, { lastFiredKey: "not-a-date" }).shouldFire).toBe(true);
});

// fireDailyIfDue / fireWeeklyIfDue / fireEveryNDaysIfDue — FS-backed marker persistence.

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wall-clock-schedule-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("fireDailyIfDue returns true once at the target hour, then false on re-poll", async () => {
  const markerPath = join(dir, ".deep-dream-schedule.json");
  const at2305 = new Date(2026, 8, 14, 23, 5);
  const at2310 = new Date(2026, 8, 14, 23, 10);

  expect(await fireDailyIfDue(markerPath, 23, at2305)).toBe(true);
  expect(await fireDailyIfDue(markerPath, 23, at2310)).toBe(false);
});

test("fireDailyIfDue fires again on a later day at the target hour", async () => {
  const markerPath = join(dir, ".deep-dream-schedule.json");
  const day1 = new Date(2026, 8, 14, 23, 5);
  const day2 = new Date(2026, 8, 15, 23, 5);

  expect(await fireDailyIfDue(markerPath, 23, day1)).toBe(true);
  expect(await fireDailyIfDue(markerPath, 23, day2)).toBe(true);
});

test("fireDailyIfDue survives a missing/corrupt marker file", async () => {
  const markerPath = join(dir, "nested", "does-not-exist.json");
  const at2305 = new Date(2026, 8, 14, 23, 5);
  expect(await fireDailyIfDue(markerPath, 23, at2305)).toBe(true);
});

test("fireWeeklyIfDue fires only once on the target weekday+hour, not on other polls that day", async () => {
  const markerPath = join(dir, ".weekly-schedule.json");
  const sunday1am = new Date(2026, 8, 13, 1, 5);
  const sundayLater = new Date(2026, 8, 13, 1, 45);
  const nextSunday = new Date(2026, 8, 20, 1, 5);

  expect(await fireWeeklyIfDue(markerPath, 1, 0, sunday1am)).toBe(true);
  expect(await fireWeeklyIfDue(markerPath, 1, 0, sundayLater)).toBe(false);
  expect(await fireWeeklyIfDue(markerPath, 1, 0, nextSunday)).toBe(true);
});

test("fireEveryNDaysIfDue fires on day 0, not on day 1 or 2, then again on day 3", async () => {
  const markerPath = join(dir, ".lucid-sweep-schedule.json");
  const day0 = new Date(2026, 8, 14, 3, 5);
  const day1 = new Date(2026, 8, 15, 3, 5);
  const day2 = new Date(2026, 8, 16, 3, 5);
  const day3 = new Date(2026, 8, 17, 3, 5);

  expect(await fireEveryNDaysIfDue(markerPath, 3, 3, day0)).toBe(true);
  expect(await fireEveryNDaysIfDue(markerPath, 3, 3, day1)).toBe(false);
  expect(await fireEveryNDaysIfDue(markerPath, 3, 3, day2)).toBe(false);
  expect(await fireEveryNDaysIfDue(markerPath, 3, 3, day3)).toBe(true);
});

test("fireEveryNDaysIfDue keeps its marker on disk, so a restart never fires twice in the window", async () => {
  const markerPath = join(dir, ".lucid-sweep-schedule.json");
  expect(await fireEveryNDaysIfDue(markerPath, 3, 3, new Date(2026, 8, 14, 3, 5))).toBe(true);
  // A fresh process re-reads the same marker file: the same window is still spent.
  expect(await fireEveryNDaysIfDue(markerPath, 3, 3, new Date(2026, 8, 14, 3, 35))).toBe(false);
  expect(await fireEveryNDaysIfDue(markerPath, 3, 3, new Date(2026, 8, 16, 3, 5))).toBe(false);
  expect(await fireEveryNDaysIfDue(markerPath, 3, 3, new Date(2026, 8, 17, 3, 5))).toBe(true);
});

test("fireEveryNDaysIfDue works across a month boundary", async () => {
  const markerPath = join(dir, ".lucid-sweep-schedule.json");
  expect(await fireEveryNDaysIfDue(markerPath, 3, 3, new Date(2026, 0, 30, 3, 5))).toBe(true);
  expect(await fireEveryNDaysIfDue(markerPath, 3, 3, new Date(2026, 0, 31, 3, 5))).toBe(false);
  expect(await fireEveryNDaysIfDue(markerPath, 3, 3, new Date(2026, 1, 1, 3, 5))).toBe(false);
  expect(await fireEveryNDaysIfDue(markerPath, 3, 3, new Date(2026, 1, 2, 3, 5))).toBe(true);
});

test("fireEveryNDaysIfDue survives a missing marker file and fires in the first window", async () => {
  const markerPath = join(dir, "nested", "does-not-exist.json");
  expect(await fireEveryNDaysIfDue(markerPath, 3, 3, new Date(2026, 8, 14, 3, 5))).toBe(true);
});
