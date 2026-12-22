import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { auditAgentReview } from "../../src/review-loop/agent-provenance";

const workflowFile = () => resolve(import.meta.dir, "../../docs/ci/agent-provenance.workflow.yml");
const workflow = () => Bun.YAML.parse(readFileSync(workflowFile(), "utf8")) as any;

test("AP-6 the workflow is a template a maintainer installs under .github/workflows", () => {
  const installed = resolve(import.meta.dir, "../../.github/workflows/agent-provenance.yml");
  const text = readFileSync(workflowFile(), "utf8");
  // Both states are legal: not installed, or installed and identical to the template.
  expect(existsSync(installed) ? readFileSync(installed, "utf8") : text).toBe(text);
  expect(text).toContain("# Install as .github/workflows/agent-provenance.yml");
});

test("AP-6 every check is a separate, non-required pull_request job", () => {
  const value = workflow();
  expect(value.on).toEqual({
    pull_request: { types: ["opened", "synchronize", "reopened"] },
    pull_request_review: { types: ["submitted", "dismissed"] },
  });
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
    const checkout = job.steps.find((s: any) => s.uses?.startsWith("actions/checkout@"));
    expect(checkout.with["persist-credentials"]).toBe(false);
    expect(job.steps.find((s: any) => s.uses?.startsWith("oven-sh/setup-bun@")).with)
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
  // Staleness is judged inside the pull request: the committed file against the registry committed beside
  // it. Against the trusted base registry the documented provisioning flow (register a key, regenerate,
  // commit both) would always fail while a registry edit with a stale file would pass.
  expect(signers).toContain(
    "bun scripts/agent-provenance.ts signers candidate/allowed_signers candidate/data/agent-signers.json",
  );
});

test("AP-6 the secret scan reuses the repository guard from the trusted base on the pull request's commits", () => {
  const scan = workflow().jobs["secret-scan"].steps.map((s: any) => s.run ?? "").join("\n");
  expect(scan).toContain('bun scripts/publish-guard.ts candidate --public --since "$BASE_SHA"');
});

test("AP-6 every job runs the verifier from the trusted base and inspects the head as data", () => {
  const value = workflow();
  for (const [name, job] of Object.entries(value.jobs) as Array<[string, any]>) {
    const checkout = job.steps.filter((s: any) => s.uses?.startsWith("actions/checkout@"));
    expect(checkout[0]!.with.ref).toBe("${{ github.event.pull_request.base.sha }}");
    // The candidate head is a second, separate checkout: never the workspace the verifier runs from.
    if (name === "review") continue;
    expect(checkout[1]!.with).toMatchObject({ ref: "${{ github.event.pull_request.head.sha }}", path: "candidate" });
    expect(checkout[1]!.with.path).not.toBe(".");
  }
});

test("AP-6 approvals count only on the exact head, aggregated across every page", () => {
  const steps = workflow().jobs.review.steps;
  const collect = steps.map((s: any) => s.run ?? "").join("\n");
  const env = Object.assign({}, ...steps.map((s: any) => s.env ?? {}));
  // One aggregated collection before grouping: `--slurp` + `add`, never a per-page group_by.
  // `gh` rejects `--slurp` together with `--jq`, so the pages are slurped to a scratch file and a
  // separate `jq` aggregates them: the slurped call must not carry `--jq`.
  expect(collect).toContain("gh api --paginate --slurp \"repos/$REPO/pulls/$PR/reviews?per_page=100\"");
  expect(collect).not.toMatch(/--slurp[^\n]*--jq/);
  expect(collect).toContain("add");
  expect(collect).toContain("commit_id == env.HEAD_SHA");
  expect(collect).toContain("state == \"APPROVED\"");
  expect(collect).toContain("state == \"CHANGES_REQUESTED\"");
  expect(collect).toContain('state == "DISMISSED"');
  // The state filter must precede the grouping, or a COMMENTED review would void a verdict.
  expect(collect.indexOf('.state == "APPROVED" or .state == "CHANGES_REQUESTED"'))
    .toBeLessThan(collect.indexOf("group_by(.user.login)"));
  expect(collect.indexOf('.state == "DISMISSED"'))
    .toBeLessThan(collect.indexOf("group_by(.user.login)"));
  expect(collect).not.toContain('.state == "COMMENTED"');
  expect(env.HEAD_SHA).toBe("${{ github.event.pull_request.head.sha }}");
});

test("AP-6 the review jq filter preserves a later DISMISSED verdict across pages on HEAD_SHA", () => {
  const steps = workflow().jobs.review.steps;
  const collect = steps.map((s: any) => s.run ?? "").join("\n");
  const match = collect.match(/(?:^|\s)jq '([^']+)'/);
  expect(match).not.toBeNull();
  const jqFilter = match![1]!;
  const HEAD_SHA = "head-sha-1172";
  const pages = [
    [
      { user: { login: "eli[bot]" }, commit_id: HEAD_SHA, state: "APPROVED", submitted_at: "2026-12-01T10:00:00Z" },
      { user: { login: "eli[bot]" }, commit_id: "old", state: "APPROVED", submitted_at: "2026-12-01T12:00:00Z" },
    ],
    [
      { user: { login: "eli[bot]" }, commit_id: HEAD_SHA, state: "COMMENTED", submitted_at: "2026-12-01T10:30:00Z" },
      { user: { login: "eli[bot]" }, commit_id: HEAD_SHA, state: "DISMISSED", submitted_at: "2026-12-01T11:00:00Z" },
    ],
  ];
  const dir = mkdtempSync(join(tmpdir(), "agent-provenance-jq-"));
  try {
    const pagesPath = join(dir, "reviews-pages.json");
    writeFileSync(pagesPath, JSON.stringify(pages));
    const result = Bun.spawnSync(["jq", jqFilter, pagesPath], {
      env: { ...process.env, HEAD_SHA },
    });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    const approvals = JSON.parse(result.stdout.toString());
    expect(approvals).toEqual([{ login: "eli[bot]", state: "DISMISSED" }]);
    expect(auditAgentReview({
      branch: "jade/fix",
      maintainers: ["maintainer"],
      apps: { "jade[bot]": "jade", "eli[bot]": "eli" },
      paths: ["src/a.ts"],
      approvals,
    })).toEqual({ ok: false, required: true, problems: ["approval_missing"] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AP-6 a review submission or dismissal re-evaluates the verdict without a push", () => {
  const value = workflow();
  expect(value.on.pull_request_review.types).toEqual(["submitted", "dismissed"]);
  // Under pull_request_review `github.head_ref` is empty; the payload always carries the ref.
  const review = JSON.stringify(value.jobs.review.steps);
  expect(review).toContain("github.event.pull_request.head.ref");
  expect(review).not.toContain("github.head_ref");
});
