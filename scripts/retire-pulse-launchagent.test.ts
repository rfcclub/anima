import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkPulseReadiness,
  decideRetirement,
  probeKick,
  resolveHealthUrl,
  parseLaunchPrint,
  retirePulseLaunchAgent,
  retirementExitCode,
  PULSE_ANIMA_LAUNCHD_LABEL,
  retirementStamp,
  type CommandRunner,
  type RetireResult,
} from "./retire-pulse-launchagent.ts";

// PO-7: the old Pulse LaunchAgent may only be retired once castle really
// schedules the slots, outside a slot hour, and with no kick mid-run —
// otherwise no entry point is left that runs a slot.

const IN_SLOT = new Date(2026, 9, 22, 7, 15); // 07:00 local is a slot hour (two-slot cadence)
const OUTSIDE_SLOT = new Date(2026, 9, 22, 11, 30); // between the 07:00 and 19:00 slots

const READY = { ready: true } as const;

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
  const decision = decideRetirement({ now: IN_SLOT, castlePulseRunning: true, readiness: READY, kick: "none" });
  expect(decision.action).toBe("refuse");
  if (decision.action !== "refuse") throw new Error("unreachable");
  expect(decision.reason).toMatch(/slot hour/);
  expect(decision.code).toBe("slot-hour");
});

test("PO-7: retirement is refused while castle's Pulse is not reported running, so a degraded startup cannot stop the only scheduler", () => {
  const decision = decideRetirement({ now: OUTSIDE_SLOT, castlePulseRunning: false, readiness: READY, kick: "none" });
  expect(decision.action).toBe("refuse");
  if (decision.action !== "refuse") throw new Error("unreachable");
  expect(decision.reason).toMatch(/pulseAnima/);
  expect(decision.code).toBe("castle-not-running");
});

test("PO-7: a probe error is not a pass — an unknown kick status refuses", () => {
  const decision = decideRetirement({ now: OUTSIDE_SLOT, castlePulseRunning: true, readiness: READY, kick: "unknown" });
  expect(decision.action).toBe("refuse");
  if (decision.action !== "refuse") throw new Error("unreachable");
  expect(decision.code).toBe("kick-unknown");
});

test("PO-7: pgrep exit 1 means no kick, while other exits and throws are unknown", async () => {
  const none = await probeKick(() => fail(1));
  const running = await probeKick(() => ok("1234\n"));
  const errored = await probeKick(() => fail(2, "pgrep: cannot stat /proc"));
  const threw = await probeKick(() => { throw new Error("spawn failed"); });

  expect(none).toBe("none");
  expect(running).toBe("running");
  expect(errored).toBe("unknown");
  expect(threw).toBe("unknown");
});

test("PO-7: retirement is refused while a kick script is still running", () => {
  const decision = decideRetirement({ now: OUTSIDE_SLOT, castlePulseRunning: true, readiness: READY, kick: "running" });
  expect(decision.action).toBe("refuse");
  if (decision.action !== "refuse") throw new Error("unreachable");
  expect(decision.reason).toMatch(/kick/);
  expect(decision.code).toBe("kick-running");
});

test("PO-7: outside a slot hour, with castle running and no kick, retirement proceeds", () => {
  const decision = decideRetirement({ now: OUTSIDE_SLOT, castlePulseRunning: true, readiness: READY, kick: "none" });
  expect(decision.action).toBe("retire");
});

test("PO-7: a running /health with missing Pulse prerequisites is refused — the timer alone proves nothing", async () => {
  calls.length = 0;
  const runner = makeRunner([[/(?:)/, () => ok()]]);
  const renamed: string[] = [];

  const result = await retirePulseLaunchAgent({
    now: OUTSIDE_SLOT,
    castlePulseRunning: true, // the timer is installed and /health says running
    readiness: { ready: false, reason: "pulse-anima scripts are missing in /x" },
    kick: "none",
    runner,
    plistPath: "/Users/x/Library/LaunchAgents/com.anima.pulse-anima.plist",
    renameFile: (_from, to) => { renamed.push(to); },
    stamp: "20261022-1100",
  });

  expect(result).toEqual({
    action: "refused",
    code: "pulse-not-ready",
    reason: "pulse-anima scripts are missing in /x — the running scheduler could not run a slot",
  } satisfies RetireResult);
  // Nothing touched: the only scheduler that works keeps running.
  expect(calls).toEqual([]);
  expect(renamed).toEqual([]);
});

test("PO-7: readiness requires a readable state.json and every script the sequence runs", () => {
  const dir = mkdtempSync(join(tmpdir(), "pulse-ready-"));
  try {
    const scripts = [
      "pulse-anima-pre.sh",
      "pulse-anima-post.sh",
      "pulse-anima-cycle.sh",
      "pulse-anima-stage-event.sh",
      "disruption-check.sh",
    ];
    for (const script of scripts) writeFileSync(join(dir, script), "#!/bin/bash\n");
    writeFileSync(join(dir, "state.json"), JSON.stringify({
      cycles: {
        observe: { next: "milo" },
        reflect: { next: "cleo" },
        dream: { next: "sam" },
        integrate: { next: "bruno" },
      },
    }));

    expect(checkPulseReadiness(dir)).toEqual({ ready: true });

    rmSync(join(dir, "disruption-check.sh"));
    expect(checkPulseReadiness(dir)).toMatchObject({ ready: false });
    expect(checkPulseReadiness(dir).reason).toMatch(/disruption-check\.sh/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PO-7: a directory at a required script path is not a runnable prerequisite", () => {
  const dir = mkdtempSync(join(tmpdir(), "pulse-ready-"));
  try {
    for (const script of [
      "pulse-anima-pre.sh",
      "pulse-anima-post.sh",
      "pulse-anima-cycle.sh",
      "pulse-anima-stage-event.sh",
      "disruption-check.sh",
    ]) {
      mkdirSync(join(dir, script));
    }
    writeFileSync(join(dir, "state.json"), JSON.stringify({
      cycles: {
        observe: { next: "milo" },
        reflect: { next: "cleo" },
        dream: { next: "sam" },
        integrate: { next: "bruno" },
      },
    }));

    // access(R_OK) succeeds on directories, so this must fail on isFile().
    expect(checkPulseReadiness(dir)).toMatchObject({ ready: false });
    expect(checkPulseReadiness(dir).reason).toMatch(/pulse-anima-pre\.sh/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PO-7: readiness is refused when state.json is missing or has no rotation", () => {
  const dir = mkdtempSync(join(tmpdir(), "pulse-ready-"));
  try {
    for (const script of [
      "pulse-anima-pre.sh",
      "pulse-anima-post.sh",
      "pulse-anima-cycle.sh",
      "pulse-anima-stage-event.sh",
      "disruption-check.sh",
    ]) writeFileSync(join(dir, script), "#!/bin/bash\n");

    expect(checkPulseReadiness(dir)).toMatchObject({ ready: false });
    expect(checkPulseReadiness(dir).reason).toMatch(/state\.json/);

    writeFileSync(join(dir, "state.json"), JSON.stringify({ cycles: {} }));
    expect(checkPulseReadiness(dir)).toMatchObject({ ready: false });
    expect(checkPulseReadiness(dir).reason).toMatch(/state\.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PO-7: only exit 0 is loaded and only exit 113 is not loaded", () => {
  expect(parseLaunchPrint(0)).toBe("loaded");
  expect(parseLaunchPrint(113)).toBe("not-loaded");
  for (const exitCode of [1, 64, 112, 125, -1]) {
    expect(parseLaunchPrint(exitCode)).toBe("unknown");
  }
});

test("PO-7: a non-113 launchctl print failure refuses retirement — no bootout, no plist rename", async () => {
  calls.length = 0;
  const runner = makeRunner([[/(?:)/, () => fail(125, "Bootstrap failed: input/output error")]]);
  const renamed: string[] = [];

  const result = await retirePulseLaunchAgent({
    now: OUTSIDE_SLOT,
    castlePulseRunning: true,
    readiness: READY,
    kick: "none",
    runner,
    plistPath: "/Users/x/Library/LaunchAgents/com.anima.pulse-anima.plist",
    renameFile: (_from, to) => { renamed.push(to); },
    stamp: "20261022-1100",
  });

  expect(result).toEqual({ action: "probe-failed", exitCode: 125 } satisfies RetireResult);
  expect(calls).toEqual([["launchctl", "print", `gui/${process.getuid?.() ?? 0}/${PULSE_ANIMA_LAUNCHD_LABEL}`]]);
  expect(renamed).toEqual([]);
  expect(retirementExitCode(result)).not.toBe(0);
});

test("PO-7: a non-113 print after bootout also refuses instead of claiming retirement", async () => {
  calls.length = 0;
  let prints = 0;
  const runner = makeRunner([
    [/^launchctl print /, () => (++prints === 1 ? ok("\tpid = 100") : fail(112))],
    [/^launchctl bootout /, () => ok()],
  ]);
  const renamed: string[] = [];

  const result = await retirePulseLaunchAgent({
    now: OUTSIDE_SLOT,
    castlePulseRunning: true,
    readiness: READY,
    kick: "none",
    runner,
    plistPath: "/Users/x/Library/LaunchAgents/com.anima.pulse-anima.plist",
    renameFile: (_from, to) => { renamed.push(to); },
    stamp: "20261022-1100",
  });

  expect(result).toEqual({ action: "probe-failed", exitCode: 112 } satisfies RetireResult);
  expect(renamed).toEqual([]);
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
    readiness: READY,
    kick: "none",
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
    readiness: READY,
    kick: "none",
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
    readiness: READY,
    kick: "none",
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
    readiness: READY,
    kick: "none",
    runner,
    plistPath: "/Users/x/Library/LaunchAgents/com.anima.pulse-anima.plist",
    renameFile: (_from, to) => { renamed.push(to); },
    stamp: "20261022-1100",
  });

  expect(result.action).toBe("still-loaded");
  // The plist is kept so the service it names can still be inspected.
  expect(renamed).toEqual([]);
  // deploy.sh must treat this as a failure, not a "try again later".
  expect(retirementExitCode(result)).not.toBe(0);
  expect(retirementExitCode(result)).not.toBe(retirementExitCode({ action: "refused", code: "slot-hour", reason: "x" }));
});

test("PO-7: a refused retirement runs no launchctl commands at all", async () => {
  calls.length = 0;
  const runner = makeRunner([[/(?:)/, () => ok()]]);

  const result = await retirePulseLaunchAgent({
    now: IN_SLOT,
    castlePulseRunning: true,
    readiness: READY,
    kick: "none",
    runner,
    plistPath: "/Users/x/Library/LaunchAgents/com.anima.pulse-anima.plist",
    renameFile: () => { throw new Error("must not rename"); },
    stamp: "20261022-1100",
  });

  expect(result.action).toBe("refused");
  expect(calls).toEqual([]);
});

test("PO-7: a failed kick probe refuses end to end — no launchd command runs", async () => {
  calls.length = 0;
  // pgrep exits 2, exactly as a real probe failure would.
  const runner = makeRunner([[/^pgrep /, () => fail(2, "pgrep: cannot stat /proc")]]);
  const renamed: string[] = [];

  const result = await retirePulseLaunchAgent({
    now: OUTSIDE_SLOT,
    castlePulseRunning: true,
    readiness: READY,
    kick: await probeKick(runner),
    runner,
    plistPath: "/Users/x/Library/LaunchAgents/com.anima.pulse-anima.plist",
    renameFile: (_from, to) => { renamed.push(to); },
    stamp: "20261022-1100",
  });

  expect(result).toMatchObject({ action: "refused", code: "kick-unknown" });
  // Only pgrep ran: no bootout, no rename.
  expect(calls).toEqual([["pgrep", "-f", "pulse-anima-kick.sh"]]);
  expect(renamed).toEqual([]);
});

test("PO-7: the retired plist stamp has no trailing dot", () => {
  const stamp = retirementStamp(new Date("2026-12-09T19:05:07.123Z"));
  expect(stamp).toBe("20261209190507");
  expect(stamp).not.toContain(".");
});

test("PO-7: the health URL follows the deploy's PORT, and ANIMA_HEALTH_URL wins", () => {
  expect(resolveHealthUrl({})).toBe("http://127.0.0.1:3700/health");
  expect(resolveHealthUrl({ PORT: "4100" })).toBe("http://127.0.0.1:4100/health");
  expect(resolveHealthUrl({ PORT: "4100", ANIMA_HEALTH_URL: "http://127.0.0.1:5000/health" }))
    .toBe("http://127.0.0.1:5000/health");
  // Same empty-value fallback as deploy.sh's ${VAR:-default}.
  expect(resolveHealthUrl({ PORT: "", ANIMA_HEALTH_URL: "" })).toBe("http://127.0.0.1:3700/health");
});

test("PO-7: deploy.sh hands the same health URL to verification and retirement", () => {
  const script = readFileSync(join(import.meta.dir, "deploy.sh"), "utf8");

  // One variable, both steps — a non-default PORT can no longer silently
  // check one server and retire against another.
  expect(script).toContain('HEALTH_URL="');
  expect(script).toContain('bun scripts/verify-health.ts "$HEALTH_URL"');
  expect(script).toContain('ANIMA_HEALTH_URL="$HEALTH_URL" bun scripts/retire-pulse-launchagent.ts');
  expect(script).not.toContain('"http://127.0.0.1:${PORT:-3700}/health"');
});

test("PO-7: deploy.sh fails when the LaunchAgent is still loaded, and only defers a slot-hour refusal", () => {
  const script = readFileSync(join(import.meta.dir, "deploy.sh"), "utf8");
  const block = script.split("# 10. Retire the old Pulse LaunchAgent")[1]?.split("echo \"[11/11] Done.\"")[0];
  expect(block).toBeDefined();

  // The exit status is captured, not discarded, so each reason gets its own line.
  expect(block).toContain("RETIRE_STATUS=$?");
  expect(block).toContain('case "$RETIRE_STATUS"');
  // A still-loaded agent means two schedulers are running: the deploy fails.
  expect(block).toMatch(/4\)[\s\S]*exit 1/);
  // A slot-hour refusal is legitimate and keeps the deploy green.
  expect(block).toMatch(/3\)/);
  expect(block).toMatch(/slot hour/);
});
