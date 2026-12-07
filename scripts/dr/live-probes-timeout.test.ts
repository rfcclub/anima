import { expect, test } from "bun:test";
import { createBunCommandRunner } from "./live-probes.ts";

// Deliberate contract: even when the direct child exits 0 at ~1ms, a descendant holding stdout/stderr
// open makes the captured output potentially incomplete, so the runner cancels both readers at the
// deadline and merges the outcome to timedOut=true, exitCode=null (fail-closed unknown probe).
test("exited child with grandchild holding pipes open deliberately settles as timedOut=true exitCode=null", async () => {
  const realRunner = createBunCommandRunner();
  const started = Date.now();
  const timed = await realRunner({
    command: "sh",
    args: ["-c", "echo listening; sleep 3 & exit 0"],
    timeoutMs: 300,
    maxOutputBytes: 4096,
  });
  const elapsed = Date.now() - started;
  expect(timed.timedOut).toBe(true);
  expect(timed.exitCode).toBeNull();
  expect(timed.exitedBeforeTimeout).toBe(true);
  expect(elapsed).toBeLessThan(1500);
});
