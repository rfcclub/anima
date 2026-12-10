/**
 * A separate process that contends for one beam-file lock (#631 review).
 *
 * The stale-reclaim race is a schedule between two *processes*: one waiter must unlink after a
 * peer has already published its own lock. Two waiters inside one test process can only interleave
 * at await points, which makes that window unreachable, so the regression test spawns real
 * processes and records the interval each one held the lock.
 *
 * argv: <lockPath> <logPath> <holdMs>
 */
import { appendFileSync } from "node:fs";
import { acquireBeamFileLock } from "../../../src/dream/light-nap";

const lockPath = process.argv[2]!;
const logPath = process.argv[3]!;
const holdMs = Number(process.argv[4] ?? "25");

const lock = await acquireBeamFileLock(lockPath, { staleMs: 1000, waitMs: 10000, retryMs: 1 });
const start = performance.timeOrigin + performance.now();
await new Promise<void>((resolve) => setTimeout(resolve, holdMs));
const end = performance.timeOrigin + performance.now();
appendFileSync(logPath, `${start} ${end}\n`);
await lock.release();
