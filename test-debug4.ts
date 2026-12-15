import { runBench, scriptedPlanner, BENCH_TASKS } from "./src/codemode/bench";

const report = await runBench({ planner: scriptedPlanner(), runs: 2 });
const direct = report.arms.find(a => a.arm === "direct-tools")!;
console.log("passRate:", direct.passRate);
for (const run of direct.runs) {
  console.log(`run ${run.run}:`);
  for (const t of run.tasks) {
    console.log(`  ${t.task}: ${t.passed ? "PASS" : "FAIL"} (${t.rounds} rounds)`);
  }
}
