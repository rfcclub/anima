import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
const root = resolve(import.meta.dir, "../..");
const wf: any = Bun.YAML.parse(readFileSync(resolve(root, ".github/workflows/security.yml"), "utf8"));
test("security workflow runs on pull requests, master and a weekly schedule", () => {
  expect(wf.on.pull_request).toBeDefined();
  expect(wf.on.pull_request_target).toBeUndefined();
  expect(wf.on.schedule.length).toBe(1);
  expect(wf.permissions).toEqual({ contents: "read" });
});
test("security workflow pins every action by commit SHA and bounds job time", () => {
  for (const job of Object.values<any>(wf.jobs)) {
    expect(job["timeout-minutes"]).toBeLessThanOrEqual(15);
    for (const s of job.steps) if (s.uses) expect(s.uses).toMatch(/@[a-f0-9]{40}$/);
  }
});
test("only trusted runs may write security events with the dependency alerts", () => {
  expect(wf.jobs["dependency-audit"].permissions).toEqual({ contents: "read" });
  expect(wf.jobs["dependency-alerts"].if).toBe("github.event_name != 'pull_request'");
});
test("pull request analysis never uploads and never prints findings", () => {
  const analyze = wf.jobs.codeql.steps.find((s: any) => s.uses?.includes("codeql-action/analyze"));
  expect(analyze.if).toBe("github.event_name != 'pull_request'");
  const delta = wf.jobs.codeql.steps.find((s: any) => s.run?.includes("codeql-delta.sh"));
  expect(delta.if).toBe("github.event_name == 'pull_request'");
  expect(delta.env.BASE_SHA).toContain("github.event.pull_request.base.sha");
});
test("dependency audit runs the negative control before the audit and prints counts only", () => {
  const runs = wf.jobs["dependency-audit"].steps.map((s: any) => s.run ?? "");
  expect(runs.findIndex((r: string) => r.endsWith("osv-audit.sh control"))).toBeGreaterThan(-1);
  expect(runs.findIndex((r: string) => r.endsWith("osv-audit.sh control"))).toBeLessThan(runs.findIndex((r: string) => r.endsWith("osv-audit.sh audit")));
  const script = readFileSync(resolve(root, ".github/scripts/osv-audit.sh"), "utf8");
  expect(script).toContain("sha256sum -c");
  expect(script).not.toMatch(/cat "\$out"|cat "\$work\/result/);
});

test("OSV audit uses Bun-compatible CLI and exercises the same lockfile format", () => {
  const script = readFileSync(resolve(root, ".github/scripts/osv-audit.sh"), "utf8");
  expect(script).toMatch(/^VERSION=2\./m);
  expect(script).toContain('scan source --format');
  expect(script).toContain('sample="$work/bun.lock"');
  expect(script).not.toContain("package-lock.json");
  expect(script).toMatch(/could not run \(exit \$code\).*>&2/);
});
