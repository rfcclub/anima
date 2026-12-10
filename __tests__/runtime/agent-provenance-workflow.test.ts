import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const workflowFile = () => resolve(import.meta.dir, "../../docs/ci/agent-provenance.workflow.yml");
const workflow = () => Bun.YAML.parse(readFileSync(workflowFile(), "utf8")) as any;

test("AP-6 the workflow is a template a maintainer installs under .github/workflows", () => {
  const installed = resolve(import.meta.dir, "../../.github/workflows/agent-provenance.yml");
  expect(existsSync(installed)).toBe(false);
  const text = readFileSync(workflowFile(), "utf8");
  expect(text).toContain("# Install as .github/workflows/agent-provenance.yml");
});

test("AP-6 every check is a separate, non-required pull_request job", () => {
  const value = workflow();
  expect(value.on).toEqual({ pull_request: null });
  expect(value.on.pull_request_target).toBeUndefined();
  expect(value.permissions).toEqual({ contents: "read", "pull-requests": "read" });
  // A required check lives in branch protection, not in the workflow: nothing here may fail the whole run
  // before the individual verdicts are reported.
  expect(value.jobs.signers).toBeDefined();
  expect(value.jobs.provenance).toBeDefined();
  expect(value.jobs.review).toBeDefined();
  expect(value.jobs["secret-scan"]).toBeDefined();
});

test("AP-6 actions are pinned and checkout keeps no credentials", () => {
  const value = workflow();
  for (const job of Object.values(value.jobs) as any[]) {
    for (const step of job.steps.filter((s: any) => s.uses)) expect(step.uses).toMatch(/@[a-f0-9]{40}$/);
    const checkout = job.steps.find((s: any) => s.uses.startsWith("actions/checkout@"));
    expect(checkout.with["persist-credentials"]).toBe(false);
    expect(job.steps.find((s: any) => s.uses.startsWith("oven-sh/setup-bun@")).with)
      .toEqual({ "bun-version-file": ".bun-version" });
  }
  // The commit check needs the whole history; the authorization check fetches the PR head and base.
  expect(value.jobs.provenance.steps[0].with["fetch-depth"]).toBe(0);
});

test("AP-6 the review job reads the PR number from the event, not from prose", () => {
  const review = JSON.stringify(workflow().jobs.review.steps);
  expect(review).toContain("github.event.pull_request.number");
  expect(review).toContain("pulls/$PR/files");
  expect(review).toContain("pulls/$PR/reviews");
  expect(review).toContain("scripts/agent-provenance.ts review");
});

test("AP-6 the signer job fails when allowed_signers is stale", () => {
  const signers = workflow().jobs.signers.steps.map((s: any) => s.run ?? "").join("\n");
  expect(signers).toContain("bun scripts/agent-provenance.ts signers");
});

test("AP-6 the secret scan reuses the repository guard on the pull request's own commits", () => {
  const scan = workflow().jobs["secret-scan"].steps.map((s: any) => s.run ?? "").join("\n");
  expect(scan).toContain('bun scripts/publish-guard.ts . --public --since "origin/$BASE_REF"');
});
