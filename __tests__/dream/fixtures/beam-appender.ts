/**
 * A separate process that appends one beam to a room's beam files (#631 review).
 *
 * The in-process beam-file lock cannot prove the cross-process one works: each `anima` process has
 * its own `beamFileLocks` map, so two processes that end different sessions on the same date would
 * both read-modify-write `staging/beams/<date>.md` and the last writer would drop the other's
 * beams. This fixture lets a test run the real append path in sibling processes and assert that no
 * beam is lost.
 */
import { appendBeamEntries } from "../../../src/dream/light-nap";

const roomDir = process.argv[2]!;
const session = process.argv[3]!;
const timestamp = process.argv[4]!;

await appendBeamEntries(roomDir, [
  {
    timestamp,
    agent: "finn",
    session,
    keywords: ["pattern"],
    source: "cross-session-memory",
    content: `beam from ${session}`,
  },
]);

console.log("appended");
