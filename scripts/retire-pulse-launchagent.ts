#!/usr/bin/env bun
/**
 * pulse-single-owner PO-7: retire the old Pulse LaunchAgent, once castle is
 * really the only scheduler.
 *
 * Two schedulers have been firing the same four Pulse stages in the same
 * slot since 2026-09-05 — the LaunchAgent `com.anima.pulse-anima` (via
 * `pulse-anima-kick.sh`) and castle's `PulseAnimaDispatcher`. Every stage is
 * a paid agent turn, so most slots paid twice and a stage's rotation could
 * advance twice.
 *
 * Retiring the LaunchAgent is the last deploy step, and it must never leave
 * a slot with no owner:
 *  - outside a slot hour (a slot that started would be killed mid-run),
 *  - only when `/health` reports castle's Pulse dispatcher running
 *    (`pulse-readiness.ts` — a degraded startup still answers 200),
 *  - only when the dispatcher's prerequisites are actually there (state.json
 *    readable, pre/post/stage scripts present) — `ReflectionScheduler.start()`
 *    installs the timer and `/health` turns `running` before a single stage
 *    has run, so a host missing the Pulse directory would otherwise report
 *    `running` and lose the only scheduler that worked, and
 *  - only when no kick script is still running (a failed probe is not
 *    "no kick" — it refuses).
 *
 * The plist is renamed aside rather than deleted, so login does not load the
 * job again but the removed definition remains inspectable.
 *
 * The exit code tells deploy.sh what happened; `still-loaded` must fail the
 * deploy rather than continue with both schedulers running.
 */

import { accessSync, constants, existsSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PULSE_ANIMA_HEALTH_FIELD, PULSE_ANIMA_RUNNING } from "../src/continuity/pulse-readiness";
import { PULSE_ANIMA_SLOT_HOURS, readPulseAnimaState } from "../src/continuity/pulse-anima-dispatcher";

/** The LaunchAgent that still runs `pulse-anima-kick.sh`. */
export const PULSE_ANIMA_LAUNCHD_LABEL = "com.anima.pulse-anima";

/** Default `<colony-dir>/hive/pulse-anima` — the same PULSE_DIR
 *  `reflection-engine.ts` wires into the dispatcher. */
export function pulseAnimaDir(home: string = homedir()): string {
  return join(home, "agora", "hive", "pulse-anima");
}

/** Every script the castle sequence invokes, plus the state file it reads. */
const PULSE_ANIMA_REQUIRED_SCRIPTS = [
  "pulse-anima-pre.sh",
  "pulse-anima-post.sh",
  "pulse-anima-cycle.sh",
  "pulse-anima-stage-event.sh",
  "disruption-check.sh",
] as const;

export interface CommandRun {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (cmd: string, args: string[]) => CommandRun | Promise<CommandRun>;

/** Whether castle can actually run a slot: an installed timer is not enough. */
export interface PulseReadiness {
  ready: boolean;
  reason?: string;
}

/** Checks the prerequisites the dispatcher reads on execution, not on
 *  startup: `state.json` (rotation `next` per stage) and the scripts. */
export function checkPulseReadiness(
  dir: string = pulseAnimaDir(),
  readable: (path: string) => boolean = isReadableFile,
): PulseReadiness {
  const stateFilePath = join(dir, "state.json");
  if (!readable(stateFilePath)) {
    return { ready: false, reason: `pulse-anima state.json is missing or unreadable (${stateFilePath})` };
  }
  try {
    readPulseAnimaState(stateFilePath);
  } catch (err) {
    return {
      ready: false,
      reason: `pulse-anima state.json is not usable (${stateFilePath}): ${(err as Error).message}`,
    };
  }
  const missing = PULSE_ANIMA_REQUIRED_SCRIPTS.filter((script) => !readable(join(dir, script)));
  if (missing.length > 0) {
    return { ready: false, reason: `pulse-anima scripts are missing or unreadable in ${dir}: ${missing.join(", ")}` };
  }
  return { ready: true };
}

/** A directory at a required script path is not a runnable prerequisite:
 *  `accessSync(R_OK)` alone succeeds on directories. */
function isReadableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** `pgrep` answered: 0 = a kick is alive, 1 = no match, anything else is a
 *  failed probe — not evidence that a kick stopped. */
export type KickStatus = "none" | "running" | "unknown";

export async function probeKick(
  runner: CommandRunner,
  pattern = "pulse-anima-kick.sh",
): Promise<KickStatus> {
  let result: CommandRun;
  try {
    result = await runner("pgrep", ["-f", pattern]);
  } catch {
    return "unknown";
  }
  if (result.exitCode === 0) return "running";
  if (result.exitCode === 1) return "none";
  return "unknown";
}

/** Why retirement was refused. Each reason has its own exit code so the
 *  deploy can tell "legitimate, try later" from "this deploy is not safe". */
export type RefusalCode =
  | "slot-hour"
  | "castle-not-running"
  | "pulse-not-ready"
  | "kick-running"
  | "kick-unknown";

export type RetirementDecision =
  | { action: "retire" }
  | { action: "refuse"; reason: string; code: RefusalCode };

/** The preconditions, all checked before any command runs. */
export function decideRetirement(input: {
  now: Date;
  castlePulseRunning: boolean;
  readiness: PulseReadiness;
  kick: KickStatus;
}): RetirementDecision {
  if (PULSE_ANIMA_SLOT_HOURS.has(input.now.getHours())) {
    return {
      action: "refuse",
      code: "slot-hour",
      reason: `a Pulse slot hour (${input.now.getHours()}:00 local) is in progress — deploy outside 07/19 local`,
    };
  }
  if (!input.castlePulseRunning) {
    return {
      action: "refuse",
      code: "castle-not-running",
      reason: `/health does not report ${PULSE_ANIMA_HEALTH_FIELD}=${PULSE_ANIMA_RUNNING} — castle is not scheduling the slots`,
    };
  }
  if (!input.readiness.ready) {
    return {
      action: "refuse",
      code: "pulse-not-ready",
      reason: `${input.readiness.reason ?? "Pulse prerequisites are missing"} — the running scheduler could not run a slot`,
    };
  }
  if (input.kick === "running") {
    return { action: "refuse", code: "kick-running", reason: "pulse-anima-kick.sh is still running" };
  }
  if (input.kick === "unknown") {
    return {
      action: "refuse",
      code: "kick-unknown",
      reason: "could not tell whether pulse-anima-kick.sh is still running (pgrep failed)",
    };
  }
  return { action: "retire" };
}

/** `launchctl print` exited: 0 = loaded, 113 = "Could not find service" (not
 *  loaded), anything else = a failed probe. Only 113 proves the job is gone;
 *  112 (wrong domain/uid) or 125 must not be read as "not loaded". */
export type LaunchProbe = "loaded" | "not-loaded" | "unknown";

export function parseLaunchPrint(exitCode: number): LaunchProbe {
  if (exitCode === 0) return "loaded";
  if (exitCode === 113) return "not-loaded";
  return "unknown";
}

export type RetireResult =
  | { action: "refused"; reason: string; code: RefusalCode }
  | { action: "retired"; bootedOut: boolean; plistRetiredTo: string | null }
  | { action: "still-loaded" }
  | { action: "probe-failed"; exitCode: number; bootedOut: boolean };

export interface RetireOptions {
  now: Date;
  castlePulseRunning: boolean;
  readiness: PulseReadiness;
  kick: KickStatus;
  runner: CommandRunner;
  /** Where the loaded job's definition lives, if it is still on disk. */
  plistPath: string;
  /** Injected so tests never touch a real LaunchAgents directory. */
  renameFile?: (from: string, to: string) => void;
  /** Appended to the plist name; without `.plist` so login stops loading it. */
  stamp: string;
  uid?: number;
}

/** Boots the agent out (when loaded), verifies it is gone, then renames its
 *  plist aside. Refuses — running no commands at all — when a precondition
 *  fails. */
export async function retirePulseLaunchAgent(options: RetireOptions): Promise<RetireResult> {
  const decision = decideRetirement(options);
  if (decision.action === "refuse") {
    return { action: "refused", reason: decision.reason, code: decision.code };
  }

  const uid = options.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
  const target = `gui/${uid}/${PULSE_ANIMA_LAUNCHD_LABEL}`;
  const probe = async (): Promise<{ status: LaunchProbe; exitCode: number }> => {
    const result = await options.runner("launchctl", ["print", target]);
    return { status: parseLaunchPrint(result.exitCode), exitCode: result.exitCode };
  };

  let bootedOut = false;
  const before = await probe();
  // Only 113 means "not loaded". A different non-zero exit (112 for a wrong
  // domain/uid, 125, …) says nothing about whether the job is loaded, so
  // retiring on it could rename the plist while the agent keeps running.
  if (before.status === "unknown") return { action: "probe-failed", exitCode: before.exitCode, bootedOut: false };
  if (before.status === "loaded") {
    await options.runner("launchctl", ["bootout", target]);
    bootedOut = true;
    // A bootout that exits 0 does not prove the job is gone; only a failing
    // print does. Keeping the plist when it is still loaded leaves the
    // service inspectable instead of hiding it.
    const after = await probe();
    if (after.status === "unknown") return { action: "probe-failed", exitCode: after.exitCode, bootedOut: true };
    if (after.status === "loaded") return { action: "still-loaded" };
  }

  const retiredTo = `${options.plistPath}.retired-${options.stamp}`;
  const rename = options.renameFile ?? ((from, to) => renameSync(from, to));
  let plistRetiredTo: string | null = retiredTo;
  try {
    rename(options.plistPath, retiredTo);
  } catch (err) {
    // No plist on disk is normal (the job may already have been retired by
    // hand); any other failure is reported by the caller, not swallowed.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") plistRetiredTo = null;
    else throw err;
  }
  return { action: "retired", bootedOut, plistRetiredTo };
}

/** Exit codes deploy.sh keys off. A slot-hour refusal is legitimate (the job
 *  simply stays loaded for a later deploy); everything that means "the
 *  replacement is not usable, or the old job is still there" is a failure. */
export const RETIRE_EXIT_CODE = {
  retired: 0,
  unexpected: 1,
  "slot-hour": 3,
  "still-loaded": 4,
  "castle-not-running": 5,
  "pulse-not-ready": 6,
  "kick-running": 7,
  "kick-unknown": 7,
  "probe-failed": 8,
} as const;

export function retirementExitCode(result: RetireResult): number {
  if (result.action === "retired") return RETIRE_EXIT_CODE.retired;
  if (result.action === "still-loaded") return RETIRE_EXIT_CODE["still-loaded"];
  if (result.action === "probe-failed") return RETIRE_EXIT_CODE["probe-failed"];
  return RETIRE_EXIT_CODE[result.code];
}

/** Reads `pulseAnima` off the running server's `/health`. A server that does
 *  not answer is not "running" — refusing is the safe direction. */
export async function castlePulseRunning(
  healthUrl: string,
  fetcher: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const response = await fetcher(healthUrl);
    if (!response.ok) return false;
    const body = (await response.json()) as Record<string, unknown>;
    return body[PULSE_ANIMA_HEALTH_FIELD] === PULSE_ANIMA_RUNNING;
  } catch {
    return false;
  }
}

/** The one health URL this deploy uses — deploy.sh passes the same value to
 *  its health check and to this step, so a non-default `PORT` cannot make the
 *  two look at different servers. */
export function resolveHealthUrl(env: Record<string, string | undefined>): string {
  // `:-` in deploy.sh treats an empty value as unset; match that here.
  return env.ANIMA_HEALTH_URL || `http://127.0.0.1:${env.PORT || "3700"}/health`;
}

/** `YYYYMMDDHHMMSS` for the retired plist name. The date/time separators go,
 *  but the decimal point before milliseconds must not be left behind. */
export function retirementStamp(now: Date): string {
  return now.toISOString().replace(/[-:T]/g, "").slice(0, 14);
}

async function main(): Promise<void> {
  const runner: CommandRunner = (cmd, args) => {
    const proc = Bun.spawnSync([cmd, ...args], { stdout: "pipe", stderr: "pipe" });
    return {
      // Only pgrep's explicit exit 1 means "no match". A missing exit status
      // (for example a signal-terminated probe) is not that answer.
      exitCode: proc.exitCode ?? -1,
      stdout: proc.stdout.toString(),
      stderr: proc.stderr.toString(),
    };
  };
  const now = new Date();
  const result = await retirePulseLaunchAgent({
    now,
    castlePulseRunning: await castlePulseRunning(resolveHealthUrl(process.env)),
    readiness: checkPulseReadiness(),
    kick: await probeKick(runner),
    runner,
    plistPath: join(homedir(), "Library", "LaunchAgents", `${PULSE_ANIMA_LAUNCHD_LABEL}.plist`),
    stamp: retirementStamp(now),
  });

  if (result.action === "refused") {
    console.error(`  ⚠ LaunchAgent ${PULSE_ANIMA_LAUNCHD_LABEL} NOT retired [${result.code}]: ${result.reason}`);
    if (result.code === "slot-hour") {
      console.error("    Re-run this step later, outside a slot hour.");
    } else {
      console.error("    The old job stays loaded; fix the reason above and re-run the deploy.");
    }
  } else if (result.action === "still-loaded") {
    console.error(`  ⚠ ${PULSE_ANIMA_LAUNCHD_LABEL} is still loaded after bootout — plist kept for inspection`);
  } else if (result.action === "probe-failed") {
    if (result.bootedOut) {
      console.error(
        `  ⚠ bootout of ${PULSE_ANIMA_LAUNCHD_LABEL} ran, but the follow-up launchctl print exited ${result.exitCode} — ` +
        "state unknown (plist kept); check `launchctl print` by hand before re-running the deploy",
      );
    } else {
      console.error(
        `  ⚠ launchctl print ${PULSE_ANIMA_LAUNCHD_LABEL} exited ${result.exitCode} before any bootout — ` +
        "only 113 means \"not loaded\"; nothing was changed",
      );
    }
  } else {
    console.log(
      `  ✓ LaunchAgent ${PULSE_ANIMA_LAUNCHD_LABEL} retired`
      + (result.bootedOut ? " (booted out)" : " (was not loaded)")
      + (result.plistRetiredTo ? `; plist renamed to ${result.plistRetiredTo}` : "; no plist on disk"),
    );
  }
  process.exit(retirementExitCode(result));
}

if (import.meta.main) {
  if (!existsSync(join(homedir(), "Library", "LaunchAgents"))) {
    console.log("  • not macOS — no LaunchAgent to retire");
  } else {
    await main();
  }
}
