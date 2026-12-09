import { expect, test } from "bun:test";
import {
  decideRetirement,
  retirePulseLaunchAgent,
  PULSE_ANIMA_LAUNCHD_LABEL,
  type CommandRunner,
  type RetireResult,
} from "./retire-pulse-launchagent.ts";

// PO-7: the old Pulse LaunchAgent may only be retired once castle really
// schedules the slots, outside a slot hour, and with no kick mid-run —
// otherwise no entry point is left that runs a slot.

const IN_SLOT = new Date(2026, 9, 22, 10, 15); // 10:00 local is a slot hour
const OUTSIDE_SLOT = new Date(2026, 9, 22, 11, 30); // between the 10:00 and 13:00 slots

const calls: string[][] = [];
const ok = (stdout = ""): { exitCode: number; stdout: string; stderr: string } => ({ exitCode: 0, stdout, stderr: "" });
const fail = (exitCode = 1, stderr = ""): { exitCode: number; stdout: string; stderr: string } => ({ exitCode, stdout: "", stderr });

function makeRunner(handlers: Array<[RegExp, () => { exitCode: number; stdout: string; stderr: string }]>): CommandRunner {
  return (cmd, args) => {
    const joined = [cmd, ...args].join(" ");
    calls.push([cmd, ...args]);
    for (const [pattern, handler] of handlers) {
      if (pattern.test(joined)) return handler();
    }
    return ok();
  };
}

test("PO-7: retirement is refused inside a slot hour, so no slot is left unclaimed by both schedulers", () => {
  const decision = decideRetirement({ now: IN_SLOT, castlePulseRunning: true, kickRunning: false });
  expect(decision.action).toBe("refuse");
  expect(decision.reason).toMatch(/slot hour/);
});

test("PO-7: retirement is refused while castle's Pulse is not reported running, so a degraded startup cannot stop the only scheduler", () => {
  const decision = decideRetirement({ now: OUTSIDE_SLOT, castlePulseRunning: false, kickRunning: false });
  expect(decision.action).toBe("refuse");
  expect(decision.reason).toMatch(/pulseAnima/);
});

test("PO-7: retirement is refused while a kick script is still running", () => {
  const decision = decideRetirement({ now: OUTSIDE_SLOT, castlePulseRunning: true, kickRunning: true });
  expect(decision.action).toBe("refuse");
  expect(decision.reason).toMatch(/kick/);
});

test("PO-7: outside a slot hour, with castle running and no kick, retirement proceeds", () => {
  const decision = decideRetirement({ now: OUTSIDE_SLOT, castlePulseRunning: true, kickRunning: false });
  expect(decision.action).toBe("retire");
});

test("PO-7: a loaded agent is booted out, its plist renamed aside, and the removal verified", async () => {
  calls.length = 0;
  let loaded = true;
  const runner = makeRunner([
    [/^launchctl print .*com\.anima\.pulse-anima$/, () => (loaded ? ok("\tpid = 100") : fail(113))],
    [/^launchctl bootout .*com\.anima\.pulse-anima$/, () => { loaded = false; return ok(); }],
  ]);
  const renamed: string[] = [];

  const result = await retirePulseLaunchAgent({
    now: OUTSIDE_SLOT,
    castlePulseRunning: true,
    kickRunning: false,
    runner,
    plistPath: "/Users/x/Library/LaunchAgents/com.anima.pulse-anima.plist",
    renameFile: (from, to) => { renamed.push(to); },
    stamp: "20261022-1100",
  });

  expect(result).toEqual({
    action: "retired",
    bootedOut: true,
    plistRetiredTo: "/Users/x/Library/LaunchAgents/com.anima.pulse-anima.plist.retired-20261022-1100",
  } satisfies RetireResult);
  expect(calls).toContainEqual(["launchctl", "bootout", `gui/${process.getuid?.() ?? 0}/${PULSE_ANIMA_LAUNCHD_LABEL}`]);
  expect(renamed).toEqual(["/Users/x/Library/LaunchAgents/com.anima.pulse-anima.plist.retired-20261022-1100"]);
  // The plist no longer ending in .plist means login does not load it again.
  expect(renamed[0].endsWith(".plist")).toBe(false);
});

test("PO-7: an agent that is not loaded is left alone — no bootout, only the plist rename", async () => {
  calls.length = 0;
  const runner = makeRunner([[/(?:)/, () => fail(113, "Could not find service")]]);
  const renamed: string[] = [];

  const result = await retirePulseLaunchAgent({
    now: OUTSIDE_SLOT,
    castlePulseRunning: true,
    kickRunning: false,
    runner,
    plistPath: "/Users/x/Library/LaunchAgents/com.anima.pulse-anima.plist",
    renameFile: (_from, to) => { renamed.push(to); },
    stamp: "20261022-1100",
  });

  expect(result.action).toBe("retired");
  expect(calls.every((call) => call[1] !== "bootout")).toBe(true);
  expect(renamed).toHaveLength(1);
});

test("PO-7: a missing plist is not an error — only bootout runs", async () => {
  calls.length = 0;
  let loaded = true;
  const runner = makeRunner([
    [/^launchctl print /, () => (loaded ? ok() : fail(113))],
    [/^launchctl bootout /, () => { loaded = false; return ok(); }],
  ]);

  const result = await retirePulseLaunchAgent({
    now: OUTSIDE_SLOT,
    castlePulseRunning: true,
    kickRunning: false,
    runner,
    plistPath: "/Users/x/Library/LaunchAgents/com.anima.pulse-anima.plist",
    renameFile: () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
    stamp: "20261022-1100",
  });

  expect(result.action).toBe("retired");
  expect(result.plistRetiredTo).toBeNull();
});

test("PO-7: still loaded after bootout means the deploy fails loudly and does not claim success", async () => {
  calls.length = 0;
  const runner = makeRunner([[/(?:)/, () => ok()]]); // print always succeeds
  const renamed: string[] = [];

  const result = await retirePulseLaunchAgent({
    now: OUTSIDE_SLOT,
    castlePulseRunning: true,
    kickRunning: false,
    runner,
    plistPath: "/Users/x/Library/LaunchAgents/com.anima.pulse-anima.plist",
    renameFile: (_from, to) => { renamed.push(to); },
    stamp: "20261022-1100",
  });

  expect(result.action).toBe("still-loaded");
  // The plist is kept so the service it names can still be inspected.
  expect(renamed).toEqual([]);
});

test("PO-7: a refused retirement runs no launchctl commands at all", async () => {
  calls.length = 0;
  const runner = makeRunner([[/(?:)/, () => ok()]]);

  const result = await retirePulseLaunchAgent({
    now: IN_SLOT,
    castlePulseRunning: true,
    kickRunning: false,
    runner,
    plistPath: "/Users/x/Library/LaunchAgents/com.anima.pulse-anima.plist",
    renameFile: () => { throw new Error("must not rename"); },
    stamp: "20261022-1100",
  });

  expect(result.action).toBe("refused");
  expect(calls).toEqual([]);
});
