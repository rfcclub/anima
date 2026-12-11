/**
 * Overhead of running a small task as a program instead of as direct tool calls (anima #427, item 3).
 *
 * The task is the same on both sides: call a granted function N times and add up the answers. "Direct" is the
 * host calling the function in its own loop (what one tool call costs without an interpreter in between);
 * "program" is one guest program doing the loop. Wall time only; no model is involved, so this measures the
 * interpreter, not the saving in model rounds that the program tool is for.
 */

import { Host, Runtime } from "psychoscript";

export interface OverheadReport {
  calls: number;
  /** The first runtime in the process: module load, build the runtime, run an empty program. */
  coldStartMs: number;
  /** Median over several further fresh runtimes in the same process. */
  startupMs: number;
  directSyncUs: number;
  programSyncUs: number;
  directAsyncUs: number;
  programAsyncUs: number;
  /** Resident set growth across the whole measurement, in megabytes. */
  rssGrowthMb: number;
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;

export async function measureOverhead(calls = 1000, startupSamples = 7): Promise<OverheadReport> {
  const syncTool = (n: number) => n + 1;
  const asyncTool = async (n: number) => n + 1;
  const makeRuntime = () =>
    Runtime.make({
      limits: { timeoutMs: 30_000 },
      globals: () => ({
        add: Host.fn(([n]) => syncTool(Number(n))),
        addLater: Host.fn(async ([n]) => asyncTool(Number(n)), { type: "async" }),
      }),
    });
  const rssBefore = process.memoryUsage().rss;

  // Modules are loaded already by the import above, so the first sample is the cold runtime, not the cold process.
  const startup: number[] = [];
  for (let sample = 0; sample < startupSamples; sample += 1) {
    const started = performance.now();
    await makeRuntime().execute("return 1");
    startup.push(performance.now() - started);
  }

  const timeIt = async (run: () => Promise<unknown> | unknown) => {
    const started = performance.now();
    await run();
    return ((performance.now() - started) * 1000) / calls;
  };

  const directSyncUs = await timeIt(() => {
    let total = 0;
    for (let n = 0; n < calls; n += 1) total += syncTool(n);
    return total;
  });
  const directAsyncUs = await timeIt(async () => {
    let total = 0;
    for (let n = 0; n < calls; n += 1) total += await asyncTool(n);
    return total;
  });

  const runtime = makeRuntime();
  const syncRun = await runtime.execute(`let total = 0; for (let n = 0; n < ${calls}; n += 1) total += add(n); return total`);
  if (!syncRun.ok) throw new Error(`sync program failed: ${syncRun.error.message}`);
  const programSyncUs = await timeIt(async () => {
    await runtime.execute(`let total = 0; for (let n = 0; n < ${calls}; n += 1) total += add(n); return total`);
  });
  const programAsyncUs = await timeIt(async () => {
    const run = await runtime.execute(`let total = 0; for (let n = 0; n < ${calls}; n += 1) total += await addLater(n); return total`);
    if (!run.ok) throw new Error(`async program failed: ${run.error.message}`);
  });

  return {
    calls,
    coldStartMs: startup[0] ?? 0,
    startupMs: median(startup.slice(1)),
    directSyncUs,
    programSyncUs,
    directAsyncUs,
    programAsyncUs,
    rssGrowthMb: (process.memoryUsage().rss - rssBefore) / 1e6,
  };
}

if (import.meta.main) {
  const report = await measureOverhead(Number(process.argv[2] ?? 1000));
  console.log(JSON.stringify(report, (_key, value) => (typeof value === "number" ? Math.round(value * 100) / 100 : value), 2));
}
