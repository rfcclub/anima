import { runBench, scriptedPlanner, BENCH_TASKS, evaluate } from "./src/codemode/bench";

const report = await runBench({ planner: scriptedPlanner(), runs: 1 });
const direct = report.arms.find(a => a.arm === 'direct-tools')!;

for (const task of direct.runs[0]!.tasks) {
  console.log(`${task.task}: ${task.passed ? 'PASS' : 'FAIL'} (${task.rounds} rounds)`);
  
  if (task.task === 'rename-symbol') {
    const tree = '/private' + require('os').tmpdir() + '/bench-debug-rename';
    import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
    import { join } from 'node:path';
    const t = mkdtempSync(join(require('os').tmpdir(), 'bench-debug-rename-'));
    const treePath = join(t, 'tree');
    mkdirSync(treePath, { recursive: true });
    writeFileSync(join(treePath, 'util.ts'), "export function newName(value: number): number {\n  return value * 2;\n}\n");
    
    const result = evaluate(treePath, `const m = await import("./util.ts"); return [typeof m.newName, m.newName?.(2), typeof m.oldName];`);
    console.log('  evaluate result:', result);
    console.log('  expected:', '["function",4,"undefined"]');
    console.log('  match:', result === '["function",4,"undefined"]');
    
    rmSync(t, { recursive: true, force: true });
  }
  
  if (task.task === 'fix-off-by-one') {
    const tree = '/private' + require('os').tmpdir() + '/bench-debug-sum';
    import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
    import { join } from 'node:path';
    const t = mkdtempSync(join(require('os').tmpdir(), 'bench-debug-sum-'));
    const treePath = join(t, 'tree');
    mkdirSync(treePath, { recursive: true });
    writeFileSync(join(treePath, 'sum.ts'), "export function sum(values: number[]): number {\n  let total = 0;\n  for (let i = 0; i < values.length; i += 1) total += values[i]!;\n  return total;\n}\n");
    
    const result = evaluate(treePath, `const { sum } = await import("./sum.ts"); return [sum([1, 2, 3]), sum([]), sum([5])];`);
    console.log('  evaluate result:', result);
    console.log('  expected:', "[6,0,5]");
    console.log('  match:', result === "[6,0,5]");
    
    rmSync(t, { recursive: true, force: true });
  }
  
  if (task.task === 'extract-constant') {
    const tree = '/private' + require('os').tmpdir() + '/bench-debug-worker';
    import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
    import { join } from 'node:path';
    const t = mkdtempSync(join(require('os').tmpdir(), 'bench-debug-worker-'));
    const treePath = join(t, 'tree');
    mkdirSync(treePath, { recursive: true });
    writeFileSync(join(treePath, 'worker.ts'), "const RETRY_DELAY = 250;\n\nexport async function work(): Promise<void> {\n  await wait(RETRY_DELAY);\n  await wait(RETRY_DELAY);\n  await wait(RETRY_DELAY);\n}\n");
    
    // Run the check logic inline
    const text = writeFileSync.toString; // noop, just to get the text
    const workerText = "const RETRY_DELAY = 250;\n\nexport async function work(): Promise<void> {\n  await wait(RETRY_DELAY);\n  await wait(RETRY_DELAY);\n  await wait(RETRY_DELAY);\n}\n";
    const constMatch = workerText.match(/const\s+(RETRY_DELAY|RETRY_MS|DELAY_MS)\s*=\s*([\d.]+)/);
    console.log('  constMatch:', constMatch);
    if (constMatch) {
      const constName = constMatch[1]!;
      const constValue = Number(constMatch[2]!);
      const calls = [...workerText.matchAll(new RegExp(`\\b${constName}\\b`, "g"))].length;
      const bareCalls = [...workerText.matchAll(/\bwait\(/g)].length;
      const lastLine = workerText.trim().split("\n").at(-1) ?? "";
      const lastCallValues = [...lastLine.matchAll(/\bwait\(([\d.]+)\)/g)].map((m) => Number(m[1]!));
      console.log('  constName:', constName, 'constValue:', constValue);
      console.log('  calls:', calls, 'bareCalls:', bareCalls);
      console.log('  lastLine:', lastLine);
      console.log('  lastCallValues:', lastCallValues);
    }
    
    rmSync(t, { recursive: true, force: true });
  }
}
