import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  auditAllowedSigners, auditCommits, renderAllowedSigners, type AgentSigners, type CommitFacts,
} from "../../src/review-loop/agent-provenance";
import {
  context, git, inspectedContext, loadContext, readCommits, releaseTrustedSigners, review, signers, withCandidate,
  type Context,
} from "../../scripts/agent-provenance";

const roots: string[] = [];
const contexts: Context[] = [];
afterEach(() => {
  for (const ctx of [...contexts.splice(0), context]) releaseTrustedSigners(ctx);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/**
 * One fixture repository whose committed allowed_signers lists every probe agent's key, the way the
 * real file lists the whole colony. Verification therefore reports a "good" signature for any
 * registered key, and the audit decides whose key it was.
 */
function fixture(agents: string[]) {
  const root = mkdtempSync(join(tmpdir(), "agent-provenance-"));
  roots.push(root);
  const base = {
    ...process.env,
    HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const run = (args: string[], extra: Record<string, string> = {}) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: root, env: { ...base, ...extra } });
    if (result.exitCode !== 0) throw new Error(`${args.join(" ")}: ${result.stderr.toString()}`);
    return result.stdout.toString();
  };
  const keys = new Map<string, string>();
  const signers: AgentSigners = { maintainers: ["maintainer"], agents: {} };
  for (const agent of agents) {
    const keyPath = join(root, `${agent}-key`);
    const keygen = Bun.spawnSync(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", agent, "-f", keyPath]);
    if (keygen.exitCode !== 0) throw new Error(keygen.stderr.toString());
    keys.set(agent, keyPath);
    signers.agents[agent] = {
      principal: `${agent}@agents.anima.invalid`,
      publicKey: readFileSync(`${keyPath}.pub`, "utf8").trim(),
      githubApp: null,
    };
  }
  const signersPath = join(root, "allowed_signers");
  writeFileSync(signersPath, renderAllowedSigners(signers));
  run(["init", "-q", "-b", "master", "."]);
  writeFileSync(join(root, "README.md"), "base\n");
  run(["add", "-A"]);
  run(["commit", "-q", "-m", "base"]);
  run(["branch", "jade/fixture"]);
  const ctx: Context = { root, registry: signers, signersPath };
  contexts.push(ctx);

  /** Commit on the checked-out branch; a signed commit always uses the named agent's key. */
  const commit = (agent: string, message: string, sign: boolean) => {
    writeFileSync(join(root, "file.txt"), `${message}\n`);
    run(["add", "-A"]);
    const env: Record<string, string> = sign ? {
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "gpg.format", GIT_CONFIG_VALUE_0: "ssh",
      GIT_CONFIG_KEY_1: "user.signingkey", GIT_CONFIG_VALUE_1: keys.get(agent)!,
    } : {};
    run(sign ? ["commit", "-q", "-S", "-m", message] : ["commit", "-q", "-m", message], env);
    return run(["rev-parse", "HEAD"]).trim();
  };
  run(["checkout", "-q", "jade/fixture"]);
  return { root, ctx, signers, keys, run, commit };
}

const audit = (ctx: Context, agent: string, range: string) =>
  auditCommits(agent, ctx.registry.agents[agent]!.publicKey, readCommits(ctx, range));

test("AP-5 a branch of signed commits with matching trailers passes", () => {
  const f = fixture(["jade"]);
  f.commit("jade", "fix the thing\n\nAgent: jade", true);
  const facts = readCommits(f.ctx, "master..jade/fixture");
  expect(facts).toHaveLength(1);
  expect(facts[0]!.signature).toBe("good");
  expect(facts[0]!.fingerprint).toMatch(/^SHA256:/);
  expect(audit(f.ctx, "jade", "master..jade/fixture")).toEqual({ ok: true, problems: [] });
});

test("AP-5 an unsigned commit on the agent branch fails", () => {
  const f = fixture(["jade"]);
  f.commit("jade", "fix\n\nAgent: jade", false);
  expect(audit(f.ctx, "jade", "master..jade/fixture").problems.map(p => p.reason)).toEqual(["unsigned"]);
});

test("AP-5 a valid signature from another agent's key fails", () => {
  const f = fixture(["jade", "eli"]);
  f.commit("eli", "fix\n\nAgent: jade", true);
  const facts = readCommits(f.ctx, "master..jade/fixture");
  expect(facts[0]!.signature).toBe("good");
  expect(audit(f.ctx, "jade", "master..jade/fixture").problems).toEqual([
    { sha: facts[0]!.sha, reason: "foreign_key" },
  ]);
});

test("AP-5 a good signature under a wrong Agent trailer fails", () => {
  const f = fixture(["jade", "eli"]);
  f.commit("jade", "fix\n\nAgent: eli", true);
  expect(audit(f.ctx, "jade", "master..jade/fixture").problems.map(p => p.reason))
    .toEqual(["agent_trailer_mismatch"]);
});

test("AP-5 every commit in the range is checked, not just the head", () => {
  const f = fixture(["jade"]);
  f.commit("jade", "first\n\nAgent: jade", true);
  f.commit("jade", "second\n\nAgent: jade", false);
  expect(audit(f.ctx, "jade", "master..jade/fixture").problems.map(p => p.reason)).toEqual(["unsigned"]);
});

test("AP-5 an agent with no registered key can never pass", () => {
  const f = fixture(["jade"]);
  f.commit("jade", "fix\n\nAgent: jade", true);
  const facts: CommitFacts[] = readCommits(f.ctx, "master..jade/fixture");
  expect(auditCommits("jade", null, facts).problems.map(p => p.reason)).toEqual(["key_unregistered"]);
});

test("AP-5 the committed allowed_signers matches the committed registry", () => {
  const repo = resolve(import.meta.dir, "../..");
  expect(readFileSync(join(repo, "allowed_signers"), "utf8")).toBe(renderAllowedSigners(context.registry));
  expect(git(context, ["rev-parse", "HEAD"]).trim()).toMatch(/^[a-f0-9]{40}$/);
});

test("AP-5 a tampered committed allowed_signers cannot vouch for a foreign key", () => {
  const f = fixture(["jade", "eli"]);
  // The pull request rewrites the committed signer file so eli's key is also jade's principal.
  const eliKey = f.ctx.registry.agents.eli!.publicKey!;
  writeFileSync(f.ctx.signersPath, renderAllowedSigners(f.ctx.registry) + `jade@agents.anima.invalid namespaces="git" ${eliKey}\n`);
  f.commit("eli", "fix\n\nAgent: jade", true);
  // Verification uses the registry render, so the extra committed entry is never trusted.
  const facts = readCommits(f.ctx, "master..jade/fixture");
  expect(facts[0]!.signature).toBe("good");
  expect(audit(f.ctx, "jade", "master..jade/fixture").problems.map(p => p.reason)).toEqual(["foreign_key"]);
});

test("AP-5 a removed committed entry cannot hide a registered key", () => {
  const f = fixture(["jade", "eli"]);
  // An empty committed file would make git report no signature at all.
  writeFileSync(f.ctx.signersPath, "# empty\n");
  f.commit("jade", "fix\n\nAgent: jade", true);
  // The registry render still lists jade's key, so the commit verifies and passes.
  expect(audit(f.ctx, "jade", "master..jade/fixture")).toEqual({ ok: true, problems: [] });
});

/** A trust root that holds only the registry a base revision would carry, never the candidate's copy. */
function trustRoot(signers: AgentSigners): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-provenance-trust-"));
  roots.push(dir);
  Bun.spawnSync(["mkdir", "-p", join(dir, "data")]);
  writeFileSync(join(dir, "data/agent-signers.json"), JSON.stringify(signers));
  writeFileSync(join(dir, "allowed_signers"), renderAllowedSigners(signers));
  return dir;
}

test("AP-5 a candidate that edits its own registry and policy still fails closed", () => {
  const f = fixture(["jade", "eli"]);
  // The pull request does everything a self-vouching change can: it rewrites data/agent-signers.json so
  // jade's principal carries eli's key, and rewrites allowed_signers to match its own registry.
  const eliKey = f.ctx.registry.agents.eli!.publicKey!;
  const selfServing: AgentSigners = {
    ...f.ctx.registry,
    agents: { ...f.ctx.registry.agents, jade: { ...f.ctx.registry.agents.jade!, publicKey: eliKey } },
  };
  Bun.spawnSync(["mkdir", "-p", join(f.root, "data")]);
  writeFileSync(join(f.root, "data/agent-signers.json"), JSON.stringify(selfServing));
  writeFileSync(join(f.root, "allowed_signers"), renderAllowedSigners(selfServing));
  f.commit("eli", "fix\n\nAgent: jade", true);

  // The verifier, the policy and the registry come from the trusted checkout; only Git facts come from
  // the candidate, so the candidate's registry and its allowed_signers are inert.
  const trusted = loadContext(trustRoot(f.ctx.registry));
  const candidate = withCandidate(trusted, f.root);
  const facts = readCommits(candidate, "master..jade/fixture");
  expect(facts[0]!.signature).toBe("good");
  expect(trusted.registry.agents.jade!.publicKey).not.toBe(eliKey);
  expect(auditCommits("jade", trusted.registry.agents.jade!.publicKey, facts).problems)
    .toEqual([{ sha: facts[0]!.sha, reason: "foreign_key" }]);
  // The candidate's committed allowed_signers is out of date against the trusted registry.
  expect(auditAllowedSigners(readFileSync(join(f.root, "allowed_signers"), "utf8"), trusted.registry).ok).toBe(false);
});

test("AP-5 the inspected repository comes from the environment, the registry never does", () => {
  const f = fixture(["jade"]);
  const inspected = inspectedContext({ AGENT_PROVENANCE_REPO: f.root });
  expect(inspected.root).toBe(f.root);
  expect(inspected.registry).toBe(context.registry);
  expect(inspectedContext({}).registry).toBe(context.registry);
});

test("AP-5 staleness is judged inside the pull request, not against the trusted registry", () => {
  const f = fixture(["jade"]);
  // The provisioning pull request registers jade's key and regenerates the committed file in one commit;
  // judged against the trusted base registry (which registers nothing) that correct change would fail.
  const dir = mkdtempSync(join(tmpdir(), "agent-provenance-stale-"));
  roots.push(dir);
  const registryPath = join(dir, "agent-signers.json");
  writeFileSync(registryPath, JSON.stringify(f.ctx.registry));
  writeFileSync(join(dir, "allowed_signers"), renderAllowedSigners(f.ctx.registry));
  expect(signers(join(dir, "allowed_signers"), registryPath)).toBe(0);
  // A registry edit that leaves the committed file stale is the failure this check exists for.
  const rotated: AgentSigners = {
    ...f.ctx.registry,
    agents: { ...f.ctx.registry.agents,
      jade: { ...f.ctx.registry.agents.jade!, publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFixtureRotatedKey" } },
  };
  writeFileSync(registryPath, JSON.stringify(rotated));
  expect(signers(join(dir, "allowed_signers"), registryPath)).toBe(1);
  // An unreadable registry is a failure, never an empty registry that would accept anything.
  expect(signers(join(dir, "allowed_signers"), join(dir, "missing.json"))).toBe(1);
});

test("AP-5 a real ssh-keygen -C public key round-trips through render and audit", () => {
  const f = fixture(["jade"]);
  const rendered = renderAllowedSigners(f.ctx.registry);
  expect(auditAllowedSigners(rendered, f.ctx.registry)).toEqual({ ok: true, problems: [] });
  expect(readFileSync(f.ctx.signersPath, "utf8")).toBe(rendered);
});

test("AP-5 a clean merge is skipped and a hand-resolved merge is audited", () => {
  const f = fixture(["jade"]);
  f.commit("jade", "one", true);
  f.run(["checkout", "-q", "-b", "side", "master"]);
  writeFileSync(join(f.root, "side.txt"), "side\n");
  f.run(["add", "-A"]);
  f.run(["commit", "-q", "-m", "side"]);
  f.run(["checkout", "-q", "jade/fixture"]);
  f.run(["merge", "-q", "--no-ff", "-m", "Merge side", "side"]);
  const reasons = (range: string) => readCommits(f.ctx, range).map(c => c.message.split("\n")[0]);
  expect(reasons("master..jade/fixture")).not.toContain("Merge side");
  f.run(["checkout", "-q", "-b", "evil", "master"]);
  writeFileSync(join(f.root, "evil.txt"), "evil\n");
  f.run(["add", "-A"]);
  f.run(["commit", "-q", "-m", "evil"]);
  f.run(["checkout", "-q", "jade/fixture"]);
  f.run(["merge", "-q", "--no-ff", "--no-commit", "evil"]);
  writeFileSync(join(f.root, "injected.txt"), "hand resolution\n");
  f.run(["add", "-A"]);
  f.run(["commit", "-q", "-m", "Merge evil"]);
  expect(reasons("master..jade/fixture")).toContain("Merge evil");
});

test("AP-5 a merge at the conflicted merge-tree tree is audited, not skipped", () => {
  const f = fixture(["jade"]);
  f.commit("jade", "one", true);
  f.run(["checkout", "-q", "-b", "side", "master"]);
  writeFileSync(join(f.root, "app.txt"), "line1\nside\n");
  f.run(["add", "-A"]);
  f.run(["commit", "-q", "-m", "side"]);
  f.run(["checkout", "-q", "master"]);
  writeFileSync(join(f.root, "app.txt"), "line1\nmaster\n");
  f.run(["add", "-A"]);
  f.run(["commit", "-q", "-m", "master"]);
  const p1 = f.run(["rev-parse", "master"]).trim();
  const p2 = f.run(["rev-parse", "side"]).trim();
  const conflicted = Bun.spawnSync(["git", "merge-tree", "--write-tree", p1, p2], { cwd: f.root });
  expect(conflicted.exitCode).not.toBe(0);
  const tree = conflicted.stdout.toString().split("\n")[0]!.trim();
  const merge = f.run(["commit-tree", tree, "-p", p1, "-p", p2, "-m", "Merge evil"]).trim();
  f.run(["branch", "-f", "jade/fixture", merge]);
  expect(f.run(["show", `${merge}:app.txt`])).toContain("<<<<<<<");
  expect(readCommits(f.ctx, "master..jade/fixture").map(c => c.sha)).toContain(merge);
});

test("AP-5 review CLI reports standing changes_requested even on non-protected work/ branches (#1171)", () => {
  const maintainer = context.registry.maintainers[0];
  const appEntry = Object.values(context.registry.agents).find(a => typeof a.githubApp === "string");
  expect(maintainer).toBeTruthy();
  expect(appEntry?.githubApp).toBeTruthy();
  const appBot = `${appEntry!.githubApp}[bot]`;

  const dir = mkdtempSync(join(tmpdir(), "agent-provenance-review-"));
  roots.push(dir);
  const pathsFile = join(dir, "paths.json");
  const approvalsFile = join(dir, "approvals.json");
  writeFileSync(pathsFile, JSON.stringify(["src/a.ts"]));

  const runReview = (approvals: Array<{ login: string; state: string }>) => {
    writeFileSync(approvalsFile, JSON.stringify(approvals));
    const logs: string[] = [];
    const errors: string[] = [];
    const origLog = console.log;
    const origError = console.error;
    console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
    try {
      const code = review("work/36-x", pathsFile, approvalsFile);
      return { code, stdout: logs.join("\n"), stderr: errors.join("\n") };
    } finally {
      console.log = origLog;
      console.error = origError;
    }
  };

  // Maintainer CHANGES_REQUESTED on a non-agent, non-protected branch must fail and report.
  const maintainerFn = runReview([{ login: maintainer!, state: "CHANGES_REQUESTED" }]);
  expect(maintainerFn.code).toBe(1);
  expect(maintainerFn.stderr).toContain("changes_requested");

  const repo = resolve(import.meta.dir, "../..");
  const cli = Bun.spawnSync(
    ["bun", "scripts/agent-provenance.ts", "review", "work/36-x", pathsFile, approvalsFile],
    { cwd: repo },
  );
  expect(cli.exitCode).toBe(1);
  expect(cli.stderr.toString()).toContain("changes_requested");

  // Registry App CHANGES_REQUESTED on a non-agent, non-protected branch must fail and report.
  const appFn = runReview([{ login: appBot, state: "CHANGES_REQUESTED" }]);
  expect(appFn.code).toBe(1);
  expect(appFn.stderr).toContain("changes_requested");

  // Outsider CHANGES_REQUESTED and empty approvals still pass with the "nothing to check" line.
  const outsiderFn = runReview([{ login: "random-user", state: "CHANGES_REQUESTED" }]);
  expect(outsiderFn.code).toBe(0);
  expect(outsiderFn.stdout).toContain("nothing to check");
  expect(outsiderFn.stderr).toBe("");

  const emptyFn = runReview([]);
  expect(emptyFn.code).toBe(0);
  expect(emptyFn.stdout).toContain("nothing to check");
  expect(emptyFn.stderr).toBe("");
});

test("AP-5 unsigned sibling commit merged into agent branch reports foreign_commit (#1174)", () => {
  const f = fixture(["jade"]);
  const jadeSha = f.commit("jade", "jade work\n\nAgent: jade", true);
  f.run(["checkout", "-q", "-b", "sibling", "master"]);
  writeFileSync(join(f.root, "sibling.txt"), "sibling work\n");
  f.run(["add", "-A"]);
  f.run(["commit", "-q", "-m", "unsigned sibling work"]);
  const siblingSha = f.run(["rev-parse", "HEAD"]).trim();
  f.run(["checkout", "-q", "jade/fixture"]);
  f.run(["merge", "-q", "--no-ff", "-m", "Merge sibling", "sibling"]);

  const facts = readCommits(f.ctx, "master..jade/fixture");
  const jadeFact = facts.find(c => c.sha === jadeSha);
  const siblingFact = facts.find(c => c.sha === siblingSha);
  expect(jadeFact?.viaMerge).toBeUndefined();
  expect(siblingFact?.viaMerge).toBe(true);
  expect(audit(f.ctx, "jade", "master..jade/fixture")).toEqual({
    ok: false,
    problems: [{ sha: siblingSha, reason: "foreign_commit" }],
  });
});

test("AP-5 signed sibling commit from another agent merged into agent branch reports foreign_commit (#1174)", () => {
  const f = fixture(["jade", "eli"]);
  const jadeSha = f.commit("jade", "jade work\n\nAgent: jade", true);
  f.run(["checkout", "-q", "-b", "eli/side", "master"]);
  writeFileSync(join(f.root, "eli.txt"), "eli work\n");
  f.run(["add", "-A"]);
  f.run(["commit", "-q", "-S", "-m", "eli work\n\nAgent: eli"], {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "gpg.format", GIT_CONFIG_VALUE_0: "ssh",
    GIT_CONFIG_KEY_1: "user.signingkey", GIT_CONFIG_VALUE_1: f.keys.get("eli")!,
  });
  const eliSha = f.run(["rev-parse", "HEAD"]).trim();
  f.run(["checkout", "-q", "jade/fixture"]);
  f.run(["merge", "-q", "--no-ff", "-m", "Merge eli/side", "eli/side"]);

  const facts = readCommits(f.ctx, "master..jade/fixture");
  expect(facts.find(c => c.sha === jadeSha)?.viaMerge).toBeUndefined();
  expect(facts.find(c => c.sha === eliSha)?.viaMerge).toBe(true);
  expect(audit(f.ctx, "jade", "master..jade/fixture")).toEqual({
    ok: false,
    problems: [{ sha: eliSha, reason: "foreign_commit" }],
  });
});

test("AP-5 clean merge of the branch owner's own signed sibling branch passes (#1174)", () => {
  const f = fixture(["jade"]);
  f.commit("jade", "jade main\n\nAgent: jade", true);
  f.run(["checkout", "-q", "-b", "jade/side", "master"]);
  writeFileSync(join(f.root, "jade-side.txt"), "jade side work\n");
  f.run(["add", "-A"]);
  f.run(["commit", "-q", "-S", "-m", "jade side\n\nAgent: jade"], {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "gpg.format", GIT_CONFIG_VALUE_0: "ssh",
    GIT_CONFIG_KEY_1: "user.signingkey", GIT_CONFIG_VALUE_1: f.keys.get("jade")!,
  });
  const sideSha = f.run(["rev-parse", "HEAD"]).trim();
  f.run(["checkout", "-q", "jade/fixture"]);
  f.run(["merge", "-q", "--no-ff", "-m", "Merge jade/side", "jade/side"]);

  const facts = readCommits(f.ctx, "master..jade/fixture");
  expect(facts.find(c => c.sha === sideSha)?.viaMerge).toBe(true);
  expect(audit(f.ctx, "jade", "master..jade/fixture")).toEqual({ ok: true, problems: [] });
});

test("AP-5 commits CLI exits 1 and prints foreign_commit for a merged foreign commit (#1174)", () => {
  const f = fixture(["jade", "eli"]);
  f.commit("jade", "jade work\n\nAgent: jade", true);
  f.run(["checkout", "-q", "-b", "eli/side", "master"]);
  writeFileSync(join(f.root, "eli.txt"), "eli work\n");
  f.run(["add", "-A"]);
  f.run(["commit", "-q", "-S", "-m", "eli work\n\nAgent: eli"], {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "gpg.format", GIT_CONFIG_VALUE_0: "ssh",
    GIT_CONFIG_KEY_1: "user.signingkey", GIT_CONFIG_VALUE_1: f.keys.get("eli")!,
  });
  const eliSha = f.run(["rev-parse", "HEAD"]).trim();
  f.run(["checkout", "-q", "jade/fixture"]);
  f.run(["merge", "-q", "--no-ff", "-m", "Merge eli/side", "eli/side"]);

  const repo = resolve(import.meta.dir, "../..");
  const trust = mkdtempSync(join(tmpdir(), "agent-provenance-cli-"));
  roots.push(trust);
  for (const rel of [
    "scripts/agent-provenance.ts",
    "src/review-loop/agent-provenance.ts",
    "src/review-loop/eligibility.ts",
    "data/pr-review-policy.json",
  ]) {
    const dest = join(trust, rel);
    mkdirSync(resolve(dest, ".."), { recursive: true });
    writeFileSync(dest, readFileSync(join(repo, rel)));
  }
  writeFileSync(join(trust, "data/agent-signers.json"), JSON.stringify(f.ctx.registry));
  writeFileSync(join(trust, "allowed_signers"), renderAllowedSigners(f.ctx.registry));

  const cli = Bun.spawnSync(
    ["bun", "scripts/agent-provenance.ts", "commits", "jade/fixture", "master", "jade/fixture"],
    { cwd: trust, env: { ...process.env, AGENT_PROVENANCE_REPO: f.root } },
  );
  expect(cli.exitCode).toBe(1);
  expect(cli.stderr.toString()).toContain(eliSha);
  expect(cli.stderr.toString()).toContain("foreign_commit");
});

test("AP-5 fast-forward merge of unsigned sibling branch with sibling ref present reports foreign_commit (#1253)", () => {
  const f = fixture(["jade", "eli"]);
  f.run(["checkout", "-q", "-b", "eli/side", "master"]);
  const eliSha = f.commit("eli", "unsigned sibling work", false);
  f.run(["checkout", "-q", "jade/fixture"]);
  f.run(["merge", "-q", "--ff-only", "eli/side"]);

  const facts = readCommits(f.ctx, "master..jade/fixture");
  expect(facts.find(c => c.sha === eliSha)?.viaMerge).toBe(true);
  expect(audit(f.ctx, "jade", "master..jade/fixture")).toEqual({
    ok: false,
    problems: [{ sha: eliSha, reason: "foreign_commit" }],
  });
});

test("AP-5 fast-forward merge of signed sibling branch followed by owner commit reports foreign_commit (#1253)", () => {
  const f = fixture(["jade", "eli"]);
  f.run(["checkout", "-q", "-b", "eli/side", "master"]);
  const eliSha = f.commit("eli", "eli work\n\nAgent: eli", true);
  f.run(["checkout", "-q", "jade/fixture"]);
  f.run(["merge", "-q", "--ff-only", "eli/side"]);
  const jadeSha = f.commit("jade", "jade followup\n\nAgent: jade", true);

  const facts = readCommits(f.ctx, "master..jade/fixture");
  expect(facts.find(c => c.sha === eliSha)?.viaMerge).toBe(true);
  expect(facts.find(c => c.sha === jadeSha)?.viaMerge).toBeUndefined();
  expect(audit(f.ctx, "jade", "master..jade/fixture")).toEqual({
    ok: false,
    problems: [{ sha: eliSha, reason: "foreign_commit" }],
  });
});

test("AP-5 owner commit followed by fast-forward merge of sibling branch branched from owner passes owner and flags sibling (#1253)", () => {
  const f = fixture(["jade", "eli"]);
  const jadeSha = f.commit("jade", "jade work\n\nAgent: jade", true);
  f.run(["checkout", "-q", "-b", "eli/side", "jade/fixture"]);
  const eliSha = f.commit("eli", "unsigned sibling on top of jade", false);
  f.run(["checkout", "-q", "jade/fixture"]);
  f.run(["merge", "-q", "--ff-only", "eli/side"]);

  const facts = readCommits(f.ctx, "master..jade/fixture");
  expect(facts.map(c => c.sha)).toEqual([jadeSha, eliSha]);
  expect(audit(f.ctx, "jade", "master..jade/fixture")).toEqual({
    ok: false,
    problems: [{ sha: eliSha, reason: "foreign_commit" }],
  });
});

test("AP-5 signed foreign-agent commit with Agent: eli reports foreign_commit even after sibling ref is deleted (#1253)", () => {
  const f = fixture(["jade", "eli"]);
  f.run(["checkout", "-q", "-b", "eli/side", "master"]);
  const eliSha = f.commit("eli", "eli work\n\nAgent: eli", true);
  f.run(["checkout", "-q", "jade/fixture"]);
  f.run(["merge", "-q", "--ff-only", "eli/side"]);
  f.run(["branch", "-D", "eli/side"]);

  const facts = readCommits(f.ctx, "master..jade/fixture");
  expect(facts.find(c => c.sha === eliSha)?.viaMerge).toBeUndefined();
  expect(audit(f.ctx, "jade", "master..jade/fixture")).toEqual({
    ok: false,
    problems: [{ sha: eliSha, reason: "foreign_commit" }],
  });
});

test("AP-5 commits CLI with detached SHA head passes branch agent and reports foreign_commit (#1253)", () => {
  const f = fixture(["jade", "eli"]);
  f.run(["checkout", "-q", "-b", "eli/side", "master"]);
  const eliSha = f.commit("eli", "unsigned sibling work", false);
  f.run(["checkout", "-q", "jade/fixture"]);
  f.run(["merge", "-q", "--ff-only", "eli/side"]);
  const headSha = f.commit("jade", "jade followup\n\nAgent: jade", true);

  const repo = resolve(import.meta.dir, "../..");
  const trust = mkdtempSync(join(tmpdir(), "agent-provenance-cli-"));
  roots.push(trust);
  for (const rel of [
    "scripts/agent-provenance.ts",
    "src/review-loop/agent-provenance.ts",
    "src/review-loop/eligibility.ts",
    "data/pr-review-policy.json",
  ]) {
    const dest = join(trust, rel);
    mkdirSync(resolve(dest, ".."), { recursive: true });
    writeFileSync(dest, readFileSync(join(repo, rel)));
  }
  writeFileSync(join(trust, "data/agent-signers.json"), JSON.stringify(f.ctx.registry));
  writeFileSync(join(trust, "allowed_signers"), renderAllowedSigners(f.ctx.registry));

  const cli = Bun.spawnSync(
    ["bun", "scripts/agent-provenance.ts", "commits", "jade/fixture", "master", headSha],
    { cwd: trust, env: { ...process.env, AGENT_PROVENANCE_REPO: f.root } },
  );
  expect(cli.exitCode).toBe(1);
  expect(cli.stderr.toString()).toContain(eliSha);
  expect(cli.stderr.toString()).toContain("foreign_commit");
  expect(cli.stderr.toString()).not.toContain("unsigned");
});

test("AP-5 unsigned commit on agent branch with no sibling ref still reports unsigned (#1253)", () => {
  const f = fixture(["jade"]);
  const jadeSha = f.commit("jade", "unsigned wip\n\nAgent: jade", false);
  const facts = readCommits(f.ctx, "master..jade/fixture");
  expect(facts.find(c => c.sha === jadeSha)?.viaMerge).toBeUndefined();
  expect(audit(f.ctx, "jade", "master..jade/fixture")).toEqual({
    ok: false,
    problems: [{ sha: jadeSha, reason: "unsigned" }],
  });
});

test("AP-5 owner-signed commit missing Agent trailer with descendant sibling ref reports agent_trailer_missing (#1286)", () => {
  const f = fixture(["jade", "eli"]);
  const jadeSha = f.commit("jade", "jade work without trailer", true);
  f.run(["branch", "eli/side", "jade/fixture"]);

  expect(audit(f.ctx, "jade", "master..jade/fixture")).toEqual({
    ok: false,
    problems: [{ sha: jadeSha, reason: "agent_trailer_missing" }],
  });
});

test("AP-5 unsigned owner commit with Agent trailer and descendant sibling ref reports unsigned (#1286)", () => {
  const f = fixture(["jade", "eli"]);
  const jadeSha = f.commit("jade", "jade wip\n\nAgent: jade", false);
  f.run(["branch", "eli/side", "jade/fixture"]);

  expect(audit(f.ctx, "jade", "master..jade/fixture")).toEqual({
    ok: false,
    problems: [{ sha: jadeSha, reason: "unsigned" }],
  });
});

test("AP-5 unsigned commit without Agent trailer and descendant sibling ref stays foreign_commit (#1286)", () => {
  // Identical git DAG/ref topology to #1253 fast-forward merge of unsigned sibling commit without trailer.
  const f = fixture(["jade", "eli"]);
  const jadeSha = f.commit("jade", "unsigned without trailer", false);
  f.run(["branch", "eli/side", "jade/fixture"]);

  expect(audit(f.ctx, "jade", "master..jade/fixture")).toEqual({
    ok: false,
    problems: [{ sha: jadeSha, reason: "foreign_commit" }],
  });
});
