/**
 * A separate process that holds a beam-file lock (#631 review).
 *
 * The test needs a *different* process to hold the lock so the pid-liveness check is exercised for
 * real: this holder takes the lock with the heartbeat effectively disabled, prints "held", then
 * sleeps. A parent that only looked at the lock's mtime age would break it; one that checks the
 * recorded pid must not, because this process is still alive.
 */
import { acquireBeamFileLock } from "../../../src/dream/light-nap";

const lockPath = process.argv[2]!;
const holdMs = Number(process.argv[3] ?? "30000");

const lock = await acquireBeamFileLock(lockPath, { heartbeatMs: 24 * 60 * 60 * 1000, staleMs: 60 * 1000 });
console.log("held");
await new Promise<void>((resolve) => setTimeout(resolve, holdMs));
await lock.release();
console.log("released");
