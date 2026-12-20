/**
 * Offline fake-provider benchmark harness tests for code_map (#278, Slice 2A).
 *
 * Fake providers and fake `fovea` binaries only: no live spend, no network hosts,
 * no third-party package downloads, and no `gh`.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertFakeBenchmarkProvider,
  formatFoveaBenchmarkReport,
  runFoveaBenchmark,
  type FoveaBenchmarkSuite,
} from "../../src/work/fovea-benchmark";
import { SANDBOX_BINARY } from "../../src/work/sandbox";

const available = existsSync(SANDBOX_BINARY);
if (!available) console.warn("fovea-benchmark tests skipped: no sandbox-exec on this platform");
const sbx = available ? describe : describe.skip;

const FIXTURE_PATH = join(import.meta.dir, "fixtures", "fovea-benchmark.json");
const FIXTURE = JSON.parse(readFileSync(FIXTURE_PATH, "utf-8")) as FoveaBenchmarkSuite;

let tempRoot: string;

beforeEach(() => {
  tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "fovea-bench-test-")));
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

sbx("fovea-code-map Slice 2A regression benchmark harness (#278)", () => {
  test("[BM-1] respects default and custom ignorePaths in benchmarked code_map view", async () => {
    const fakeBin = join(tempRoot, "fake-fovea-bm1.sh");
    writeFileSync(
      fakeBin,
      [
        "#!/bin/sh",
        "action=\"$1\"",
        "target=\"$2\"",
        "printf 'ACTION=%s\\n' \"$action\"",
        "find -L \"$target\" -maxdepth 4 2>/dev/null | sed \"s|^$target||; s|^/||\" | sort",
      ].join("\n"),
    );
    chmodSync(fakeBin, 0o755);

    const capturedOutputs: string[] = [];
    const task = FIXTURE.tasks.find((t) => t.id === "ignore-profile-silhouette")!;
    const report = await runFoveaBenchmark({
      suite: { version: 1, description: "bm1-ignore", tasks: [task] },
      foveaBinary: fakeBin,
      onCodeMapOutput(output) {
        capturedOutputs.push(output);
      },
    });

    expect(report.summary.withPassCount).toBe(1);
    expect(capturedOutputs).toHaveLength(1);
    const seen = capturedOutputs[0]!.split("\n").map((l) => l.trim()).filter(Boolean);
    expect(seen).toContain("ACTION=sketch");
    expect(seen).toContain("src/index.ts");
    expect(seen).toContain("README.md");
    expect(seen.some((p) => p.startsWith("openspec/changes"))).toBe(false);
    expect(seen.some((p) => p.startsWith("node_modules"))).toBe(false);
    expect(seen.some((p) => p.startsWith(".harness"))).toBe(false);
    expect(seen.some((p) => p.startsWith("dist"))).toBe(false);
  });

  test("[BM-2] enforces token budget bounds and output capture cap while recording budgeted tokens", async () => {
    const spawnedMarker = join(tempRoot, "spawned-invalid.txt");
    const fakeBin = join(tempRoot, "fake-fovea-bm2.sh");
    writeFileSync(
      fakeBin,
      [
        "#!/bin/sh",
        "if [ \"$3\" = \"100\" ] || [ \"$3\" = \"9999\" ]; then",
        `  echo "BAD" > "${spawnedMarker}"`,
        "fi",
        "python3 -c 'print(\"X\" * 10000)' 2>/dev/null || printf '%010000d\\n' 0",
      ].join("\n"),
    );
    chmodSync(fakeBin, 0o755);

    const suite: FoveaBenchmarkSuite = {
      version: 1,
      description: "bm2-budget",
      tasks: [
        {
          id: "budget-bounds-check",
          kind: "start-work",
          issue: 27810,
          goal: "Verify invalid budgets fail closed and valid budget caps output.",
          seed: { "README.md": "budget\n" },
          limits: { maxIterations: 6, deadlineMs: 30000 },
          codeMapConfig: { tokens: 256, timeoutMs: 5000, maxOutputChars: 24000 },
          profiles: {
            withoutCodeMap: [
              { text: '<DONE reason="ok" />', usage: { input_tokens: 400, output_tokens: 40, cache_read_tokens: 0, cache_write_tokens: 0 } },
            ],
            withCodeMap: [
              {
                text: "try too small",
                tools: [{ id: "cm-low", name: "code_map", arguments: { action: "sketch", tokens: 100 } }],
                usage: { input_tokens: 400, output_tokens: 40, cache_read_tokens: 0, cache_write_tokens: 0 },
              },
              {
                text: "try too large",
                tools: [{ id: "cm-high", name: "code_map", arguments: { action: "sketch", tokens: 9999 } }],
                usage: { input_tokens: 450, output_tokens: 40, cache_read_tokens: 0, cache_write_tokens: 0 },
              },
              {
                text: "run with valid 256 budget",
                tools: [{ id: "cm-ok", name: "code_map", arguments: { action: "sketch", tokens: 256 } }],
                usage: { input_tokens: 500, output_tokens: 40, cache_read_tokens: 0, cache_write_tokens: 0 },
              },
              { text: '<DONE reason="budget checked" />', usage: { input_tokens: 600, output_tokens: 40, cache_read_tokens: 0, cache_write_tokens: 0 } },
            ],
          },
          expected: { files: { "README.md": "budget\n" }, expectCodeMapUsed: true },
        },
      ],
    };

    const report = await runFoveaBenchmark({ suite, foveaBinary: fakeBin });
    expect(existsSync(spawnedMarker)).toBe(false);

    const withRun = report.runs.find((r) => r.profile === "withCodeMap")!;
    expect(withRun.passed).toBe(true);
    expect(withRun.codeMapCalls).toBe(3);
    expect(withRun.sawCodeMapError).toBe(true);
    expect(withRun.tokens.codeMapBudgetedTokens).toBe(256);
    // tokens=256 => captureChars = 256 * 6 = 1536, plus untrusted framing markers
    expect(withRun.tokens.codeMapOutputChars).toBeLessThanOrEqual(1700);
    expect(withRun.tokens.codeMapOutputChars).toBeGreaterThan(1500);
  });

  test("[BM-3] confines TMPDIR to work tmp, denies tree writes, and cleans mirror view", async () => {
    const fakeBin = join(tempRoot, "fake-fovea-bm3.sh");
    writeFileSync(
      fakeBin,
      [
        "#!/bin/sh",
        "target=\"$2\"",
        "real_tree=$(dirname \"$(readlink \"$target/README.md\")\")",
        "echo \"TMPDIR=$TMPDIR\"",
        "echo ok > \"$TMPDIR/allowed.txt\" 2>/dev/null && echo \"TMP_WRITE=ok\" || echo \"TMP_WRITE=fail\"",
        "echo bad > \"$real_tree/escape.txt\" 2>/dev/null && echo \"TREE_WRITE=ok\" || echo \"TREE_WRITE=denied\"",
      ].join("\n"),
    );
    chmodSync(fakeBin, 0o755);

    const observedTmpDirs: string[] = [];
    const capturedOutputs: string[] = [];
    let escapeExistsInTree = false;
    let leftoverViews: string[] = [];
    const baseTask = FIXTURE.tasks.find((t) => t.id === "ignore-profile-silhouette")!;
    const task = {
      ...baseTask,
      id: "sandbox-tmp-probe",
      profiles: {
        withoutCodeMap: [
          {
            text: "write health",
            tools: [{ id: "w1", name: "write", arguments: { path: "src/health.ts", content: "export const ok = true;\n" } }],
            usage: { input_tokens: 500, output_tokens: 60, cache_read_tokens: 0, cache_write_tokens: 0 },
          },
          { text: '<DONE reason="done" />', usage: { input_tokens: 400, output_tokens: 40, cache_read_tokens: 0, cache_write_tokens: 0 } },
        ],
        withCodeMap: baseTask.profiles.withCodeMap,
      },
    };

    const report = await runFoveaBenchmark({
      suite: { version: 1, description: "bm3-sandbox", tasks: [task] },
      foveaBinary: fakeBin,
      onWorkDir(workRoot, _t, profile) {
        if (profile === "withCodeMap") observedTmpDirs.push(join(workRoot, "tmp"));
      },
      onCodeMapOutput(output, workRoot) {
        capturedOutputs.push(output);
        escapeExistsInTree = existsSync(join(workRoot, "tree", "escape.txt"));
        const tmpDir = join(workRoot, "tmp");
        if (existsSync(tmpDir)) {
          leftoverViews = readdirSync(tmpDir).filter((n) => n.startsWith("fovea-view-"));
        }
      },
    });

    expect(report.summary.withPassCount).toBe(1);
    expect(capturedOutputs).toHaveLength(1);
    const logText = capturedOutputs[0]!;
    expect(logText).toContain("TMP_WRITE=ok");
    expect(logText).toContain("TREE_WRITE=denied");
    expect(escapeExistsInTree).toBe(false);
    expect(leftoverViews).toEqual([]);
    const tmpMatch = /TMPDIR=(.+)/.exec(logText);
    expect(tmpMatch).not.toBeNull();
    expect(observedTmpDirs.some((d) => tmpMatch![1]!.trim().startsWith(d))).toBe(true);
  });

  test("[BM-4] reports stalling fake fovea timeout cleanly without hanging", async () => {
    const fakeBin = join(tempRoot, "fake-fovea-timeout.sh");
    writeFileSync(fakeBin, "#!/bin/sh\nsleep 30\n");
    chmodSync(fakeBin, 0o755);

    const suite: FoveaBenchmarkSuite = {
      version: 1,
      description: "bm4-timeout",
      tasks: [
        {
          id: "stalling-fovea",
          kind: "start-work",
          issue: 27811,
          goal: "Attempt code_map sketch against a stalling binary.",
          seed: { "README.md": "timeout\n" },
          limits: { maxIterations: 4, deadlineMs: 10000 },
          codeMapConfig: { tokens: 256, timeoutMs: 250 },
          profiles: {
            withoutCodeMap: [
              { text: '<DONE reason="ok" />', usage: { input_tokens: 300, output_tokens: 30, cache_read_tokens: 0, cache_write_tokens: 0 } },
            ],
            withCodeMap: [
              {
                text: "call stalling map",
                tools: [{ id: "cm-slow", name: "code_map", arguments: { action: "sketch", tokens: 256 } }],
                usage: { input_tokens: 300, output_tokens: 30, cache_read_tokens: 0, cache_write_tokens: 0 },
              },
              {
                text: '<DONE reason="blocked: code_map timed out" />',
                usage: { input_tokens: 350, output_tokens: 30, cache_read_tokens: 0, cache_write_tokens: 0 },
              },
            ],
          },
          expected: { files: { "README.md": "timeout\n" }, expectCodeMapUsed: true },
        },
      ],
    };

    const started = performance.now();
    const report = await runFoveaBenchmark({ suite, foveaBinary: fakeBin });
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(8_000);
    const withRun = report.runs.find((r) => r.profile === "withCodeMap")!;
    expect(withRun.passed).toBe(false);
    expect(withRun.stopCause).toBe("blocked");
    expect(withRun.codeMapTimeoutCount).toBe(1);
    expect(withRun.sawCodeMapError).toBe(true);
  });

  test("[BM-5] runs fixed task set without vs with code_map, computes paired deltas, emits JSON report, and rejects live providers", async () => {
    expect(() => assertFakeBenchmarkProvider("claude")).toThrow();
    expect(() => assertFakeBenchmarkProvider("gemini")).toThrow();
    expect(() => assertFakeBenchmarkProvider("deepseek")).toThrow();
    await expect(
      runFoveaBenchmark({ suite: FIXTURE, providerName: "claude" }),
    ).rejects.toThrow(/forbidden/i);

    const report = await runFoveaBenchmark({ suite: FIXTURE });
    expect(report.runs).toHaveLength(FIXTURE.tasks.length * 2);
    expect(report.deltas).toHaveLength(FIXTURE.tasks.length);
    expect(report.summary.taskCount).toBe(FIXTURE.tasks.length);
    expect(report.summary.withoutPassCount).toBe(FIXTURE.tasks.length);
    expect(report.summary.withPassCount).toBe(FIXTURE.tasks.length);
    expect(report.summary.totalIterationDelta).toBeLessThan(0);
    expect(report.summary.totalTokenDelta).toBeLessThan(0);
    expect(report.summary.totalCodeMapBudgetedTokens).toBe(600 + 512 + 400);
    expect(report.summary.totalCodeMapOutputChars).toBeGreaterThan(0);

    for (const delta of report.deltas) {
      expect(delta.limitsEqual).toBe(true);
      expect(delta.withoutPassed).toBe(true);
      expect(delta.withPassed).toBe(true);
      expect(delta.iterationDelta).toBe(-1);
      expect(delta.tokenDelta).toBeLessThan(0);
      expect(Number.isFinite(delta.wallTimeDeltaMs)).toBe(true);
    }

    const json = formatFoveaBenchmarkReport(report);
    const parsed = JSON.parse(json) as typeof report;
    expect(parsed.summary).toEqual(report.summary);
    expect(parsed.deltas).toHaveLength(FIXTURE.tasks.length);

    const reportAgain = await runFoveaBenchmark({ suite: FIXTURE });
    expect(formatFoveaBenchmarkReport(reportAgain, { includeWallTime: false })).toBe(
      formatFoveaBenchmarkReport(report, { includeWallTime: false }),
    );
  }, 20_000);

  test("preserves code_map output containing blank lines followed by # directives or headings", async () => {
    const fakeBin = join(tempRoot, "fake-fovea-hash.sh");
    writeFileSync(
      fakeBin,
      [
        "#!/bin/sh",
        "printf 'header\\n\\n#include <stdio.h>\\n\\n#Title heading\\nend_marker\\n'",
      ].join("\n"),
    );
    chmodSync(fakeBin, 0o755);

    const capturedOutputs: string[] = [];
    const suite: FoveaBenchmarkSuite = {
      version: 1,
      description: "hash-line-preservation",
      tasks: [
        {
          id: "hash-lines-task",
          kind: "start-work",
          issue: 27812,
          goal: "Keep # lines intact when parsing code_map output.",
          seed: { "README.md": "ok\n" },
          limits: { maxIterations: 4, deadlineMs: 10000 },
          codeMapConfig: { tokens: 256, timeoutMs: 5000 },
          profiles: {
            withoutCodeMap: [
              { text: '<DONE reason="ok" />', usage: { input_tokens: 200, output_tokens: 20, cache_read_tokens: 0, cache_write_tokens: 0 } },
            ],
            withCodeMap: [
              {
                text: "sketch and read",
                tools: [
                  { id: "cm-hash", name: "code_map", arguments: { action: "sketch", tokens: 256 } },
                  { id: "rd-after", name: "read", arguments: { path: "README.md" } },
                ],
                usage: { input_tokens: 200, output_tokens: 20, cache_read_tokens: 0, cache_write_tokens: 0 },
              },
              {
                text: '<DONE reason="ok" />',
                usage: { input_tokens: 200, output_tokens: 20, cache_read_tokens: 0, cache_write_tokens: 0 },
              },
            ],
          },
          expected: { files: { "README.md": "ok\n" }, expectCodeMapUsed: true },
        },
      ],
    };

    const report = await runFoveaBenchmark({
      suite,
      foveaBinary: fakeBin,
      onCodeMapOutput(out) {
        capturedOutputs.push(out);
      },
    });
    expect(report.summary.withPassCount).toBe(1);
    expect(capturedOutputs).toHaveLength(1);
    expect(capturedOutputs[0]).toContain("#include <stdio.h>");
    expect(capturedOutputs[0]).toContain("#Title heading");
    expect(capturedOutputs[0]).toContain("end_marker");
  });
});
