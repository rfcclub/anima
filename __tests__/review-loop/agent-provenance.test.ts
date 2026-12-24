import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  agentOfBranch, auditAgentReview, auditAllowedSigners, auditCommits, fingerprint, parseAllowedSigners,
  renderAllowedSigners, type AgentSigners,
} from "../../src/review-loop/agent-provenance";

const key = (seed: string) => `ssh-ed25519 ${Buffer.from(`fixture-key-${seed}`).toString("base64")}`;
const registry = (): AgentSigners => ({
  maintainers: ["maintainer"],
  agents: {
    jade: { principal: "jade@agents.anima.invalid", publicKey: key("jade"), githubApp: "jade-gotako" },
    eli: { principal: "eli@agents.anima.invalid", publicKey: key("eli"), githubApp: "eli-agora-bot" },
    unprovisioned: { principal: "unprovisioned@agents.anima.invalid", publicKey: null, githubApp: null },
  },
} as AgentSigners);

describe("AP-1 branch identity", () => {
  test("an agent branch names its agent", () => {
    expect(agentOfBranch("jade/fix-the-thing")).toBe("jade");
    expect(agentOfBranch("jade/36-work")).toBe("jade");
  });
  test("non-agent branches carry no agent identity", () => {
    for (const branch of ["master", "work/36-w1", "fix/thing", "Jade/x", "-jade/x", "/jade/x", "jade", "jade/", "a b/x"]) {
      expect(agentOfBranch(branch)).toBeNull();
    }
  });
});

describe("AP-2 allowed_signers is exactly the registry", () => {
  test("the render carries one namespaced entry per provisioned agent", () => {
    const text = renderAllowedSigners(registry());
    expect(text).toContain(`jade@agents.anima.invalid namespaces="git" ${key("jade")}`);
    expect(text).toContain(`eli@agents.anima.invalid namespaces="git" ${key("eli")}`);
    expect(text).not.toContain("unprovisioned@agents.anima.invalid");
    expect(parseAllowedSigners(text).map(e => e.principal)).toEqual(["eli@agents.anima.invalid", "jade@agents.anima.invalid"]);
  });
  test("a registry round-trips through its own render", () => {
    expect(auditAllowedSigners(renderAllowedSigners(registry()), registry())).toEqual({ ok: true, problems: [] });
  });
  test("a publicKey pasted with the ssh-keygen -C comment round-trips", () => {
    const commented = { ...registry(), agents: { ...registry().agents,
      jade: { ...registry().agents.jade!, publicKey: `${key("jade")} jade` },
    } };
    const text = renderAllowedSigners(commented);
    expect(text).toContain(`jade@agents.anima.invalid namespaces="git" ${key("jade")}\n`);
    expect(text).not.toContain(`${key("jade")} jade`);
    expect(auditAllowedSigners(text, commented)).toEqual({ ok: true, problems: [] });
  });
  test("options other than the expected namespace are refused", () => {
    const text = renderAllowedSigners(registry())
      .replace('jade@agents.anima.invalid namespaces="git"', 'jade@agents.anima.invalid cert-authority,namespaces="git"');
    expect(auditAllowedSigners(text, registry()).problems).toContain("options jade@agents.anima.invalid");
  });
  test("a missing entry is out of date", () => {
    const text = renderAllowedSigners(registry()).split("\n").filter(l => !l.startsWith("jade@")).join("\n");
    expect(auditAllowedSigners(text, registry()).problems).toContain("missing jade@agents.anima.invalid");
  });
  test("a rotated key is out of date", () => {
    const text = renderAllowedSigners(registry()).replace(key("jade"), key("rotated"));
    expect(auditAllowedSigners(text, registry()).problems).toEqual(["key jade@agents.anima.invalid"]);
  });
  test("an entry for an agent the registry does not provision is out of date", () => {
    const text = renderAllowedSigners(registry()) + `\nunprovisioned@agents.anima.invalid namespaces="git" ${key("x")}\n`;
    expect(auditAllowedSigners(text, registry()).problems).toContain("unexpected unprovisioned@agents.anima.invalid");
  });
  test("an entry without the git namespace is refused", () => {
    const text = renderAllowedSigners(registry()).replace('namespaces="git" ', "");
    expect(auditAllowedSigners(text, registry()).problems.length).toBeGreaterThan(0);
  });
  test("comments and blank lines are not entries", () => {
    const text = `# generated\n\n${renderAllowedSigners(registry())}\n`;
    expect(auditAllowedSigners(text, registry())).toEqual({ ok: true, problems: [] });
  });
});

describe("AP-3 commit provenance", () => {
  const jadeKey = fingerprint(key("jade"));
  const commit = (over: Partial<{ sha: string; message: string; signature: "good" | "none" | "bad"; fingerprint: string | null; viaMerge?: boolean; viaSiblingRef?: boolean }> = {}) => ({
    sha: "a".repeat(40), message: "fix the thing\n\nAgent: jade", signature: "good" as const, fingerprint: jadeKey, ...over,
  });
  test("a signed commit with the matching trailer passes", () => {
    expect(auditCommits("jade", key("jade"), [commit()])).toEqual({ ok: true, problems: [] });
  });
  test("an unsigned commit fails", () => {
    expect(auditCommits("jade", key("jade"), [commit({ signature: "none", fingerprint: null })]).problems)
      .toEqual([{ sha: "a".repeat(40), reason: "unsigned" }]);
  });
  test("a signature that does not verify fails", () => {
    expect(auditCommits("jade", key("jade"), [commit({ signature: "bad", fingerprint: null })]).problems)
      .toEqual([{ sha: "a".repeat(40), reason: "bad_signature" }]);
  });
  test("another agent's key fails even under a valid signature", () => {
    expect(auditCommits("jade", key("jade"), [commit({ fingerprint: fingerprint(key("eli")) })]).problems)
      .toEqual([{ sha: "a".repeat(40), reason: "foreign_key" }]);
  });
  test("a missing or mismatched Agent trailer fails", () => {
    expect(auditCommits("jade", key("jade"), [commit({ message: "fix" })]).problems)
      .toEqual([{ sha: "a".repeat(40), reason: "agent_trailer_missing" }]);
    expect(auditCommits("jade", key("jade"), [commit({ message: "fix\n\nAgent: eli" })]).problems)
      .toEqual([{ sha: "a".repeat(40), reason: "agent_trailer_mismatch" }]);
    expect(auditCommits("jade", key("jade"), [commit({ message: "fix\n\nAgent: jade\nAgent: jade" })]).problems)
      .toEqual([{ sha: "a".repeat(40), reason: "agent_trailer_mismatch" }]);
  });
  test("an empty commit list proves nothing", () => {
    expect(auditCommits("jade", key("jade"), []).problems).toEqual([{ sha: null, reason: "no_commits" }]);
  });
  test("an unprovisioned agent cannot pass", () => {
    expect(auditCommits("jade", null, [commit()]).problems).toEqual([{ sha: "a".repeat(40), reason: "key_unregistered" }]);
  });
  test("a merged commit owned by another agent or unsigned reports foreign_commit", () => {
    expect(auditCommits("jade", key("jade"), [
      commit({ viaMerge: true, fingerprint: fingerprint(key("eli")), message: "sibling\n\nAgent: eli" }),
    ]).problems).toEqual([{ sha: "a".repeat(40), reason: "foreign_commit" }]);
    expect(auditCommits("jade", key("jade"), [
      commit({ viaMerge: true, signature: "none", fingerprint: null, message: "unsigned sibling" }),
    ]).problems).toEqual([{ sha: "a".repeat(40), reason: "foreign_commit" }]);
    expect(auditCommits("jade", key("jade"), [
      commit({ viaMerge: true, message: "sibling\n\nAgent: eli" }),
    ]).problems).toEqual([{ sha: "a".repeat(40), reason: "foreign_commit" }]);
  });
  test("a merged commit signed by the branch owner with matching trailer passes", () => {
    expect(auditCommits("jade", key("jade"), [commit({ viaMerge: true })])).toEqual({ ok: true, problems: [] });
  });
  test("a first-parent commit reachable from a sibling ref reports owner-specific reasons when unambiguous (#1286)", () => {
    expect(auditCommits("jade", key("jade"), [
      commit({ viaMerge: true, viaSiblingRef: true, message: "owner work without trailer" }),
    ]).problems).toEqual([{ sha: "a".repeat(40), reason: "agent_trailer_missing" }]);
    expect(auditCommits("jade", key("jade"), [
      commit({ viaMerge: true, viaSiblingRef: true, signature: "none", fingerprint: null, message: "wip\n\nAgent: jade" }),
    ]).problems).toEqual([{ sha: "a".repeat(40), reason: "unsigned" }]);
    // Indistinguishable from a fast-forwarded sibling commit, foreign key, foreign trailer, duplicate trailer, or bad signature.
    expect(auditCommits("jade", key("jade"), [
      commit({ viaMerge: true, viaSiblingRef: true, signature: "none", fingerprint: null, message: "no trailer" }),
    ]).problems).toEqual([{ sha: "a".repeat(40), reason: "foreign_commit" }]);
    expect(auditCommits("jade", key("jade"), [
      commit({ viaMerge: true, viaSiblingRef: true, fingerprint: fingerprint(key("eli")), message: "spoof\n\nAgent: jade" }),
    ]).problems).toEqual([{ sha: "a".repeat(40), reason: "foreign_commit" }]);
    expect(auditCommits("jade", key("jade"), [
      commit({ viaMerge: true, viaSiblingRef: true, message: "dup\n\nAgent: jade\nAgent: jade" }),
    ]).problems).toEqual([{ sha: "a".repeat(40), reason: "foreign_commit" }]);
    expect(auditCommits("jade", key("jade"), [
      commit({ viaMerge: true, viaSiblingRef: true, signature: "bad", fingerprint: null, message: "bad\n\nAgent: jade" }),
    ]).problems).toEqual([{ sha: "a".repeat(40), reason: "foreign_commit" }]);
    // True non-first-parent merges (viaSiblingRef unset) still collapse to foreign_commit (#1174).
    expect(auditCommits("jade", key("jade"), [
      commit({ viaMerge: true, message: "merged without trailer" }),
    ]).problems).toEqual([{ sha: "a".repeat(40), reason: "foreign_commit" }]);
    expect(auditCommits("jade", key("jade"), [
      commit({ viaMerge: true, signature: "none", fingerprint: null, message: "spoofed\n\nAgent: jade" }),
    ]).problems).toEqual([{ sha: "a".repeat(40), reason: "foreign_commit" }]);
    // Calling with viaSiblingRef alone (without viaMerge) also stays fail-closed.
    expect(auditCommits("jade", key("jade"), [
      commit({ viaSiblingRef: true, signature: "none", fingerprint: null, message: "no trailer" }),
    ]).problems).toEqual([{ sha: "a".repeat(40), reason: "foreign_commit" }]);
  });
  test("a validly signed foreign-agent commit with a foreign Agent trailer reports foreign_commit even without viaMerge (#1253)", () => {
    expect(auditCommits("jade", key("jade"), [
      commit({ fingerprint: fingerprint(key("eli")), message: "sibling work\n\nAgent: eli" }),
    ]).problems).toEqual([{ sha: "a".repeat(40), reason: "foreign_commit" }]);
    // Spoofing with the branch owner's trailer, missing trailer, or duplicate trailer stays foreign_key.
    expect(auditCommits("jade", key("jade"), [
      commit({ fingerprint: fingerprint(key("eli")), message: "spoof\n\nAgent: jade" }),
    ]).problems).toEqual([{ sha: "a".repeat(40), reason: "foreign_key" }]);
    expect(auditCommits("jade", key("jade"), [
      commit({ fingerprint: fingerprint(key("eli")), message: "no trailer" }),
    ]).problems).toEqual([{ sha: "a".repeat(40), reason: "foreign_key" }]);
    expect(auditCommits("jade", key("jade"), [
      commit({ fingerprint: fingerprint(key("eli")), message: "dup\n\nAgent: eli\nAgent: eli" }),
    ]).problems).toEqual([{ sha: "a".repeat(40), reason: "foreign_key" }]);
  });
  test("the fingerprint is the ssh-keygen SHA256 form", () => {
    const blob = Buffer.from(key("jade").split(" ")[1]!, "base64");
    expect(jadeKey).toBe("SHA256:" + createHash("sha256").update(blob).digest("base64").replace(/=+$/, ""));
  });
});

describe("AP-4 cross-agent review", () => {
  const signers = registry();
  const apps = { "jade[bot]": "jade", "eli[bot]": "eli" } as Record<string, string>;
  const review = (over: Partial<Parameters<typeof auditAgentReview>[0]> = {}) => auditAgentReview({
    branch: "jade/fix", maintainers: signers.maintainers, apps, paths: ["src/a.ts"],
    approvals: [{ login: "eli[bot]", state: "APPROVED" }], ...over,
  });
  test("a different agent approving satisfies the check", () => {
    expect(review()).toEqual({ ok: true, required: true, problems: [] });
  });
  test("a human maintainer approving satisfies the check", () => {
    expect(review({ approvals: [{ login: "maintainer", state: "APPROVED" }] })).toEqual({ ok: true, required: true, problems: [] });
  });
  test("a standing CHANGES_REQUESTED blocks even with an approval", () => {
    const value = review({ approvals: [{ login: "eli[bot]", state: "APPROVED" }, { login: "maintainer", state: "CHANGES_REQUESTED" }] });
    expect(value.ok).toBe(false);
    expect(value.problems).toEqual(["changes_requested"]);
  });
  test("a standing CHANGES_REQUESTED from a non-owner registry App blocks even with another App's approval", () => {
    expect(review({
      apps: { ...apps, "eli2[bot]": "eli2" },
      approvals: [
        { login: "eli[bot]", state: "APPROVED" },
        { login: "eli2[bot]", state: "CHANGES_REQUESTED" },
      ],
    })).toEqual({ ok: false, required: true, problems: ["changes_requested"] });
  });
  test("a block from an account outside the registry and maintainers does not count", () => {
    const value = review({ approvals: [{ login: "eli[bot]", state: "APPROVED" }, { login: "stranger", state: "CHANGES_REQUESTED" }] });
    expect(value.problems).toEqual([]);
  });
  test("no approval fails", () => {
    expect(review({ approvals: [] }).problems).toContain("approval_missing");
  });
  test("the author's own approval does not count", () => {
    expect(review({ approvals: [{ login: "jade[bot]", state: "APPROVED" }] }).problems).toContain("approval_missing");
  });
  test("a non-approving or dismissed review does not count", () => {
    for (const state of ["COMMENTED", "CHANGES_REQUESTED", "DISMISSED"]) {
      expect(review({ approvals: [{ login: "eli[bot]", state }] }).problems).toContain("approval_missing");
    }
  });
  test("a protected path always needs a human maintainer", () => {
    const value = review({ paths: [".github/workflows/ci.yml"] });
    expect(value.problems).toContain("human_approval_missing");
    expect(review({ paths: [".github/workflows/x.yml"], approvals: [{ login: "maintainer", state: "APPROVED" }] }))
      .toEqual({ ok: true, required: true, problems: [] });
  });
  test("a non-agent branch has no cross-agent requirement", () => {
    expect(auditAgentReview({ branch: "work/36-w1", maintainers: signers.maintainers, apps, paths: [], approvals: [] }))
      .toEqual({ ok: true, required: false, problems: [] });
  });
  test("protected paths on a work-lane branch still need a human maintainer", () => {
    const base = { branch: "work/36-w1", maintainers: signers.maintainers, apps, paths: [".github/workflows/ci.yml"], approvals: [] };
    expect(auditAgentReview(base)).toEqual({ ok: false, required: true, problems: ["human_approval_missing"] });
    expect(auditAgentReview({ ...base, approvals: [{ login: "eli[bot]", state: "APPROVED" }] }))
      .toEqual({ ok: false, required: true, problems: ["human_approval_missing"] });
    expect(auditAgentReview({ ...base, approvals: [{ login: "maintainer", state: "APPROVED" }] }))
      .toEqual({ ok: true, required: true, problems: [] });
  });
  test("an unknown app login cannot approve", () => {
    expect(review({ approvals: [{ login: "stranger[bot]", state: "APPROVED" }] }).problems).toContain("approval_missing");
  });
  test("a later APPROVED from the same reviewer clears an earlier CHANGES_REQUESTED", () => {
    expect(review({ approvals: [
      { login: "eli[bot]", state: "CHANGES_REQUESTED" },
      { login: "eli[bot]", state: "APPROVED" },
    ] })).toEqual({ ok: true, required: true, problems: [] });
    expect(review({ approvals: [
      { login: "Eli[bot]", state: "CHANGES_REQUESTED" },
      { login: "eli[bot]", state: "APPROVED" },
    ] })).toEqual({ ok: true, required: true, problems: [] });
  });
  test("a later COMMENTED preserves the prior verdict while DISMISSED or CHANGES_REQUESTED supersedes it", () => {
    expect(review({ approvals: [
      { login: "eli[bot]", state: "APPROVED" },
      { login: "eli[bot]", state: "COMMENTED" },
    ] })).toEqual({ ok: true, required: true, problems: [] });
    expect(review({ approvals: [
      { login: "eli[bot]", state: "APPROVED" },
      { login: "eli[bot]", state: "DISMISSED" },
    ] })).toEqual({ ok: false, required: true, problems: ["approval_missing"] });
    expect(review({ approvals: [
      { login: "eli[bot]", state: "APPROVED" },
      { login: "eli[bot]", state: "CHANGES_REQUESTED" },
    ] })).toEqual({ ok: false, required: true, problems: ["approval_missing", "changes_requested"] });
    expect(review({ approvals: [
      { login: "maintainer", state: "APPROVED" },
      { login: "eli[bot]", state: "APPROVED" },
      { login: "eli[bot]", state: "CHANGES_REQUESTED" },
    ] })).toEqual({ ok: false, required: true, problems: ["changes_requested"] });
  });
  test("out-of-order entries with submitted_at or submittedAt honor the latest timestamp", () => {
    expect(review({ approvals: [
      { login: "eli[bot]", state: "APPROVED", submitted_at: "2026-12-01T12:00:00Z" },
      { login: "eli[bot]", state: "CHANGES_REQUESTED", submitted_at: "2026-12-01T11:00:00Z" },
    ] })).toEqual({ ok: true, required: true, problems: [] });
    expect(review({ approvals: [
      { login: "eli[bot]", state: "CHANGES_REQUESTED", submitted_at: "2026-12-01T12:00:00Z" },
      { login: "eli[bot]", state: "APPROVED", submitted_at: "2026-12-01T11:00:00Z" },
    ] })).toEqual({ ok: false, required: true, problems: ["approval_missing", "changes_requested"] });
    expect(review({ approvals: [
      { login: "eli[bot]", state: "APPROVED", submittedAt: "2026-12-01T12:00:00Z" },
      { login: "eli[bot]", state: "CHANGES_REQUESTED", submittedAt: "2026-12-01T11:00:00Z" },
    ] })).toEqual({ ok: true, required: true, problems: [] });
    // Ties on identical timestamps break in favor of the later array element.
    expect(review({ approvals: [
      { login: "eli[bot]", state: "CHANGES_REQUESTED", submitted_at: "2026-12-01T12:00:00Z" },
      { login: "eli[bot]", state: "APPROVED", submitted_at: "2026-12-01T12:00:00Z" },
    ] })).toEqual({ ok: true, required: true, problems: [] });
  });
  test("the author's own App cannot block its own PR with CHANGES_REQUESTED", () => {
    expect(review({ approvals: [
      { login: "jade[bot]", state: "CHANGES_REQUESTED" },
      { login: "eli[bot]", state: "APPROVED" },
    ] })).toEqual({ ok: true, required: true, problems: [] });
    expect(review({ approvals: [
      { login: "Jade[bot]", state: "CHANGES_REQUESTED" },
      { login: "eli[bot]", state: "APPROVED" },
    ] })).toEqual({ ok: true, required: true, problems: [] });
    expect(review({ approvals: [
      { login: "jade[bot]", state: "CHANGES_REQUESTED" },
    ] })).toEqual({ ok: false, required: true, problems: ["approval_missing"] });
  });
});
