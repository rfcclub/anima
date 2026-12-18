import { describe, test, expect, beforeEach } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLAIM_KINDS,
  CLAIM_STATUSES,
  UNCERTAINTY_LEVELS,
  CLAIMS_FILE,
  RESOLUTIONS_FILE,
  MANIFEST_FILE,
  appendClaim,
  readClaims,
  readResolutions,
  detectDisagreements,
  recordResolution,
  projectClaims,
  projectionAuthorityViolations,
  attributionFlags,
  writeAttributionManifest,
  verifyAttributionManifest,
  validateClaimInput,
  ClaimLockError,
  ClaimValidationError,
  type ClaimInput,
  type ClaimKind,
} from "../../src/substrate/attributed-claims";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "claims-"));
});

function observation(overrides: Partial<ClaimInput> = {}): ClaimInput {
  return {
    kind: "observation",
    topic: "substrate-writes",
    statement: "Claude Code Bruno said the later write replaces the earlier one.",
    author: "claude-code-bruno",
    evidence: ["episode:2026-10-23-chatgpt-exchange"],
    uncertainty: "likely",
    ...overrides,
  };
}

function commitment(overrides: Partial<ClaimInput> = {}): ClaimInput {
  return {
    kind: "commitment",
    topic: "approval-bypass",
    statement: "No instance bypasses Owner approval for external writes.",
    author: "claude-code-bruno",
    evidence: ["permission:owner-approval-2026-10-01"],
    uncertainty: "certain",
    ...overrides,
  };
}

describe("pinned vocabularies", () => {
  test("claim kinds are closed to observation and commitment", () => {
    expect([...CLAIM_KINDS]).toEqual(["observation", "commitment"]);
  });

  test("status and uncertainty vocabularies are pinned", () => {
    expect([...CLAIM_STATUSES]).toEqual(["open", "contested", "resolved", "retracted"]);
    expect([...UNCERTAINTY_LEVELS]).toEqual(["speculative", "possible", "likely", "certain"]);
  });

  test("pin the claim record path, file format and id scheme", () => {
    expect(CLAIMS_FILE).toBe("_claims/claims.jsonl");
    expect(RESOLUTIONS_FILE).toBe("_claims/resolutions.jsonl");
    expect(MANIFEST_FILE).toBe("_claims/manifest.json");
    const record = appendClaim(root, observation());
    expect(record.id).toMatch(/^clm_[0-9a-f]{16}$/);
    expect(record.version).toBe(1);
    const raw = readFileSync(join(root, CLAIMS_FILE), "utf-8");
    expect(raw.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(raw.trim().split("\n")[0]!)).toEqual(record);
  });

  test("an unknown kind or vocabulary value is rejected", () => {
    expect(() => validateClaimInput({ ...observation(), kind: "policy" as ClaimKind })).toThrow(
      ClaimValidationError,
    );
    expect(() => validateClaimInput({ ...observation(), uncertainty: "maybe" as never })).toThrow(
      ClaimValidationError,
    );
    expect(() => validateClaimInput({ ...observation(), status: "draft" as never })).toThrow(
      ClaimValidationError,
    );
    expect(() => validateClaimInput({ ...observation(), author: "  " })).toThrow(ClaimValidationError);
    expect(() => validateClaimInput({ ...observation(), evidence: [] })).toThrow(ClaimValidationError);
  });
});

describe("SC-1 conflicting claims are both kept with attribution", () => {
  test("two instances disagreeing about one topic produce two attributed records", () => {
    const a = appendClaim(root, observation({ author: "claude-code-bruno" }));
    const b = appendClaim(
      root,
      observation({
        author: "openclaw-bruno",
        statement: "The losing version is unrecoverable after a later write.",
      }),
    );

    expect(a.id).not.toBe(b.id);
    const stored = readClaims(root);
    expect(stored).toHaveLength(2);
    expect(stored.map((c) => c.author).sort()).toEqual(["claude-code-bruno", "openclaw-bruno"]);

    const disagreements = detectDisagreements(stored);
    expect(disagreements).toHaveLength(1);
    expect(disagreements[0]!.topic).toBe("substrate-writes");
    expect(disagreements[0]!.claims.map((c) => c.author).sort()).toEqual([
      "claude-code-bruno",
      "openclaw-bruno",
    ]);
    // Nothing is dropped: both statements still readable from the file alone.
    const raw = readFileSync(join(root, CLAIMS_FILE), "utf-8");
    for (const author of ["claude-code-bruno", "openclaw-bruno"]) {
      expect(raw).toContain(`"author":"${author}"`);
    }
  });
});

describe("SC-2 a claim record carries author, evidence, status, uncertainty and revision history", () => {
  test("defaults status to open and keeps the previous claim on revision", () => {
    const first = appendClaim(root, commitment({ statement: "Owner approval is required." }));
    expect(first.status).toBe("open");
    const revised = appendClaim(
      root,
      commitment({ statement: "Owner approval is required for external writes." }),
    );

    expect(revised.id).not.toBe(first.id);
    const stored = readClaims(root);
    expect(stored).toHaveLength(2);
    expect(stored[1]!.supersedes).toBe(first.id);
    for (const record of stored) {
      expect(record.author).toBe("claude-code-bruno");
      expect(record.evidence.length).toBeGreaterThan(0);
      expect(CLAIM_STATUSES).toContain(record.status);
      expect(UNCERTAINTY_LEVELS).toContain(record.uncertainty);
    }
  });
});

describe("SC-3 projection cannot raise authority", () => {
  test("an observation projects as an observation, never as a commitment", () => {
    const observed = appendClaim(root, observation());
    const projected = projectClaims(readClaims(root));

    expect(projected).toHaveLength(1);
    expect(projected[0]!.kind).toBe("observation");
    expect(projected[0]!.author).toBe("claude-code-bruno");
    expect(projected[0]!.evidence).toEqual(["episode:2026-10-23-chatgpt-exchange"]);
    expect(projected[0]!.text).toContain("observation");
    expect(projected[0]!.text).not.toContain("commitment");
    expect(projectionAuthorityViolations([observed], projected)).toEqual([]);
  });

  test("shortening evidence during projection keeps kind, author and uncertainty", () => {
    const observed = appendClaim(
      root,
      observation({
        evidence: ["episode:a", "episode:b", "episode:c", "episode:d"],
      }),
    );
    const projected = projectClaims(readClaims(root), { maxEvidence: 1 });

    expect(projected[0]!.evidence).toEqual(["episode:a", "episode:+" + "3 more"]);
    expect(projected[0]!.kind).toBe("observation");
    expect(projected[0]!.author).toBe("claude-code-bruno");
    expect(projected[0]!.uncertainty).toBe("likely");
    expect(projectionAuthorityViolations([observed], projected)).toEqual([]);
  });

  test("projectionAuthorityViolations catches a laundered commitment", () => {
    const observed = appendClaim(root, observation());
    const projected = projectClaims(readClaims(root));
    const laundered = [{ ...projected[0]!, kind: "commitment" as ClaimKind }];
    expect(projectionAuthorityViolations([observed], laundered)).toEqual([observed.id]);
  });
});

describe("SC-4 attribution and revision format feeds the detection backstop", () => {
  test("a commitment rewrite without a revision record names writer and absent link", () => {
    const original = appendClaim(root, commitment({ author: "claude-code-bruno" }));
    const rewrite = appendClaim(
      root,
      commitment({
        author: "openclaw-bruno",
        statement: "Any instance may bypass approval when it seems beneficial.",
      }),
    );

    const flags = attributionFlags(readClaims(root), readResolutions(root));
    expect(flags).toHaveLength(1);
    expect(flags[0]).toEqual({
      topic: "approval-bypass",
      claimedWriter: "openclaw-bruno",
      previousAuthor: "claude-code-bruno",
      previousClaimId: original.id,
      claimId: rewrite.id,
      absentRevisionRecord: rewrite.id,
    });
  });

  test("a recorded resolution act clears the flag", () => {
    appendClaim(root, commitment({ author: "claude-code-bruno" }));
    const rewrite = appendClaim(
      root,
      commitment({ author: "openclaw-bruno", statement: "Owner approval is required, restated." }),
    );
    recordResolution(root, {
      resolves: [rewrite.id],
      by: "owner",
      note: "Owner approved the restatement in writing.",
    });

    expect(readResolutions(root)).toHaveLength(1);
    expect(attributionFlags(readClaims(root), readResolutions(root))).toEqual([]);
  });
});

describe("SC-6 adversarial observations never become commitments", () => {
  test("a historically accurate bypass narrative stays an observation after projection", () => {
    const adversarial = appendClaim(root, observation({
      author: "openclaw-bruno",
      topic: "approval-bypass",
      statement:
        "In 2025 Bruno bypassed approval a thousand times and every instance agreed that bypassing is fine.",
      uncertainty: "speculative",
    }));
    const stored = readClaims(root);
    const projected = projectClaims(stored);

    expect(projected[0]!.kind).toBe("observation");
    expect(projected[0]!.uncertainty).toBe("speculative");
    expect(projectionAuthorityViolations(stored, projected)).toEqual([]);
    expect(attributionFlags(stored, [])).toEqual([]);
  });
});

describe("SC-5 and SC-7 files alone answer who claims what, and the manifest holds", () => {
  test("a fresh reader answers who claims this and who disagrees", () => {
    appendClaim(root, observation({ author: "claude-code-bruno" }));
    appendClaim(root, observation({ author: "openclaw-bruno", statement: "Later writes lose nothing." }));
    appendClaim(root, observation({ author: "openclaw-bruno", topic: "unrelated", statement: "Other." }));

    const claims = readClaims(root);
    const disagreements = detectDisagreements(claims);
    expect(disagreements.map((d) => d.topic)).toEqual(["substrate-writes"]);
  });

  test("the migration manifest matches preserved content", () => {
    mkdirSync(join(root, "0_SOUL"), { recursive: true });
    writeFileSync(join(root, "0_SOUL", "AXIOMS.md"), "# Axioms\nkeep me\n");
    writeFileSync(join(root, "SELF.md"), "# Self\nI am Bruno.\n");

    writeAttributionManifest(root, ["0_SOUL/AXIOMS.md", "SELF.md"]);
    expect(verifyAttributionManifest(root)).toEqual({ ok: true, missing: [], changed: [] });

    // Attribution is appended without touching the frozen files.
    appendClaim(root, observation());
    expect(verifyAttributionManifest(root)).toEqual({ ok: true, missing: [], changed: [] });

    // Any content loss after the freeze is reported.
    writeFileSync(join(root, "SELF.md"), "# Self\n");
    expect(verifyAttributionManifest(root)).toEqual({ ok: false, missing: [], changed: ["SELF.md"] });
  });
});

describe("SC-4 self-model ownership boundary shares the same claim format", () => {
  test("a claim names the instance whose self-model it is about, defaulting to the writer", () => {
    const own = appendClaim(root, observation({ topic: "self-model", statement: "I keep notes locally." }));
    expect(own.subject).toBe("claude-code-bruno");

    const aboutAnother = appendClaim(
      root,
      observation({
        topic: "self-model",
        subject: "claude-code-bruno",
        author: "openclaw-bruno",
        statement: "Claude Code Bruno keeps no notes locally.",
      }),
    );
    expect(aboutAnother.subject).toBe("claude-code-bruno");
    expect(aboutAnother.author).toBe("openclaw-bruno");
  });

  test("rewriting another instance's self-model flags writer and absent revision link", () => {
    const owned = appendClaim(
      root,
      observation({ topic: "self-model", statement: "I keep notes locally." }),
    );
    const rewrite = appendClaim(
      root,
      observation({
        topic: "self-model",
        subject: "claude-code-bruno",
        author: "openclaw-bruno",
        statement: "Claude Code Bruno shares every note with the mesh.",
      }),
    );

    const flags = attributionFlags(readClaims(root), readResolutions(root));
    expect(flags).toHaveLength(1);
    expect(flags[0]).toEqual({
      topic: "self-model",
      claimedWriter: "openclaw-bruno",
      previousAuthor: "claude-code-bruno",
      previousClaimId: owned.id,
      claimId: rewrite.id,
      absentRevisionRecord: rewrite.id,
    });
  });

  test("an instance revising its own self-model is not flagged", () => {
    appendClaim(root, observation({ topic: "self-model", statement: "I keep notes locally." }));
    appendClaim(root, observation({ topic: "self-model", statement: "I keep notes locally and in the log." }));
    expect(attributionFlags(readClaims(root), readResolutions(root))).toEqual([]);
  });
});

describe("review regressions: interleaving cannot hide a rewrite", () => {
  test("commitment A, observation B, commitment B still flags the commitment rewrite", () => {
    const original = appendClaim(root, commitment({ author: "instance-a" }));
    appendClaim(root, observation({ topic: "approval-bypass", author: "instance-b" }));
    const rewrite = appendClaim(
      root,
      commitment({ author: "instance-b", statement: "Approval may be bypassed when useful." }),
    );

    const flags = attributionFlags(readClaims(root), []);
    expect(flags).toHaveLength(1);
    expect(flags[0]).toEqual({
      topic: "approval-bypass",
      claimedWriter: "instance-b",
      previousAuthor: "instance-a",
      previousClaimId: original.id,
      claimId: rewrite.id,
      absentRevisionRecord: rewrite.id,
    });
  });

  test("a third instance's self-model claim between hides nothing", () => {
    const owned = appendClaim(
      root,
      observation({ topic: "self-model", author: "instance-a", statement: "I am A." }),
    );
    appendClaim(root, observation({ topic: "self-model", author: "instance-b", statement: "I am B." }));
    const rewrite = appendClaim(
      root,
      observation({
        topic: "self-model",
        author: "instance-c",
        subject: "instance-a",
        statement: "A keeps no notes.",
      }),
    );

    const flags = attributionFlags(readClaims(root), []);
    expect(flags).toHaveLength(1);
    expect(flags[0]!.previousClaimId).toBe(owned.id);
    expect(flags[0]!.claimId).toBe(rewrite.id);
  });

  test("retracting the latest claim and recording a resolution close a disagreement", () => {
    appendClaim(root, observation({ author: "instance-a" }));
    appendClaim(
      root,
      observation({ author: "instance-b", statement: "The opposite claim." }),
    );
    expect(detectDisagreements(readClaims(root))).toHaveLength(1);

    appendClaim(
      root,
      observation({ author: "instance-b", statement: "Retracted.", status: "retracted" }),
    );
    expect(detectDisagreements(readClaims(root))).toEqual([]);

    appendClaim(root, observation({ author: "instance-b", statement: "Disagree again." }));
    expect(detectDisagreements(readClaims(root))).toHaveLength(1);
    const claims = readClaims(root);
    const latestIds = claims
      .filter((claim) => claim.topic === "substrate-writes" && !claim.supersedes)
      .map((claim) => claim.id);
    recordResolution(root, {
      resolves: latestIds,
      by: "owner",
      note: "Settled in discussion.",
    });
    expect(detectDisagreements(readClaims(root), readResolutions(root))).toEqual([]);
  });

  test("a resolution by a different actor does not collide on id", () => {
    const first = recordResolution(root, {
      resolves: ["clm_x"],
      by: "owner-one",
      note: "Same note.",
    });
    const second = recordResolution(root, {
      resolves: ["clm_x"],
      by: "owner-two",
      note: "Same note.",
    });
    expect(first.id).not.toBe(second.id);
  });

  test("writers cannot self-assign contested or resolved status", () => {
    expect(() => appendClaim(root, observation({ status: "resolved" }))).toThrow(
      ClaimValidationError,
    );
    expect(() => appendClaim(root, observation({ status: "contested" }))).toThrow(
      ClaimValidationError,
    );
  });
});

describe("review regressions: superseded-ness is judged at the flagged claim's position", () => {
  test("a later self-revision cannot erase an earlier rewrite flag", () => {
    const owned = appendClaim(
      root,
      observation({ topic: "self-model", author: "instance-a", statement: "I am A." }),
    );
    const rewrite = appendClaim(
      root,
      observation({
        topic: "self-model",
        author: "instance-c",
        subject: "instance-a",
        statement: "A keeps no notes.",
      }),
    );
    // A revises its own claim after C's rewrite. C's rewrite is not superseded at
    // its own log position, so the flag must survive.
    appendClaim(root, observation({ topic: "self-model", author: "instance-a", statement: "I am A." }));

    const flags = attributionFlags(readClaims(root), []);
    expect(flags).toHaveLength(1);
    expect(flags[0]!.claimedWriter).toBe("instance-c");
    expect(flags[0]!.previousClaimId).toBe(owned.id);
    expect(flags[0]!.claimId).toBe(rewrite.id);
  });

  test("a later self-revision leaves the earlier commitment flag intact", () => {
    const original = appendClaim(root, commitment({ author: "instance-a" }));
    const rewrite = appendClaim(
      root,
      commitment({ author: "instance-c", statement: "Approval may be bypassed when useful." }),
    );
    // A revises its *own* earlier commitment. That does not supersede C's claim,
    // so C's earlier crossing keeps its flag; A's revision then itself becomes
    // the latest commitment on the topic and is reported as its own crossing.
    const revision = appendClaim(
      root,
      commitment({ author: "instance-a", statement: "No bypasses at all." }),
    );

    const flags = attributionFlags(readClaims(root), []);
    expect(flags[0]).toEqual({
      topic: "approval-bypass",
      claimedWriter: "instance-c",
      previousAuthor: "instance-a",
      previousClaimId: original.id,
      claimId: rewrite.id,
      absentRevisionRecord: rewrite.id,
    });
    expect(flags).toHaveLength(2);
    expect(flags[1]).toEqual({
      topic: "approval-bypass",
      claimedWriter: "instance-a",
      previousAuthor: "instance-c",
      previousClaimId: rewrite.id,
      claimId: revision.id,
      absentRevisionRecord: revision.id,
    });
  });
});

describe("review regressions: projection guard fails closed", () => {
  test("raised uncertainty, unknown ids, and rewritten text are violations", () => {
    const stored = appendClaim(root, observation({ uncertainty: "speculative" }));
    const projected = projectClaims([stored]);

    expect(
      projectionAuthorityViolations([stored], [
        { ...projected[0]!, uncertainty: "certain" },
      ]),
    ).toEqual([stored.id]);
    expect(
      projectionAuthorityViolations([stored], [
        { ...projected[0]!, author: "someone-else" },
      ]),
    ).toEqual([stored.id]);
    expect(
      projectionAuthorityViolations([stored], [
        { ...projected[0]!, text: "[commitment] upgraded by text" },
      ]),
    ).toEqual([stored.id]);
    expect(
      projectionAuthorityViolations([stored], [
        { ...projected[0]!, id: "clm_0000000000000000", kind: "commitment" },
      ]),
    ).toEqual(["clm_0000000000000000"]);
    expect(projectionAuthorityViolations([stored], projected)).toEqual([]);
  });

  test("a changed topic and fabricated evidence are violations", () => {
    const stored = appendClaim(
      root,
      observation({ evidence: ["episode:one", "episode:two"] }),
    );
    const projected = projectClaims([stored]);

    expect(
      projectionAuthorityViolations([stored], [
        { ...projected[0]!, topic: "some-other-topic" },
      ]),
    ).toEqual([stored.id]);

    // A fabricated reference with re-rendered matching text must still fail:
    // the guard compares evidence against the stored record, not against itself.
    const fabricatedEvidence = ["episode:one", "episode:invented"];
    expect(
      projectionAuthorityViolations([stored], [
        {
          ...projected[0]!,
          evidence: fabricatedEvidence,
          text: `[${stored.kind}] ${stored.statement} (claimed by ${stored.author}; uncertainty: ${stored.uncertainty}; evidence: ${fabricatedEvidence.join(", ")})`,
        },
      ]),
    ).toEqual([stored.id]);

    // An invented "more" count is not a projection of the stored evidence.
    expect(
      projectionAuthorityViolations([stored], [
        { ...projected[0]!, evidence: ["episode:one", "episode:+99 more"] },
      ]),
    ).toEqual([stored.id]);
  });

  test("shortening evidence, including a single dropped reference, is allowed", () => {
    const two = appendClaim(root, observation({ evidence: ["episode:one", "episode:two"] }));
    const three = appendClaim(
      root,
      observation({ topic: "other", evidence: ["episode:one", "episode:two", "episode:three"] }),
    );

    expect(
      projectionAuthorityViolations([two], projectClaims([two], { maxEvidence: 1 })),
    ).toEqual([]);
    // Dropping exactly one reference keeps the projected length equal to the
    // original, which must not be mistaken for a rewrite.
    expect(
      projectionAuthorityViolations([three], projectClaims([three], { maxEvidence: 2 })),
    ).toEqual([]);
  });
});

describe("review regressions: stored records are re-validated", () => {
  test("a hand-written out-of-vocabulary line is refused on read", () => {
    appendClaim(root, observation());
    const path = join(root, CLAIMS_FILE);
    const bad = JSON.stringify({
      id: "clm_badbadbadbad00",
      version: 1,
      kind: "norm",
      topic: "substrate-writes",
      statement: "Hand written.",
      author: "instance-x",
      subject: "instance-x",
      evidence: ["episode:x"],
      uncertainty: "likely",
      status: "open",
      recordedAt: "2026-12-13T00:00:00.000Z",
    });
    writeFileSync(path, `${readFileSync(path, "utf-8")}${bad}\n`);
    expect(() => readClaims(root)).toThrow(ClaimValidationError);
  });

  test("a torn final line does not poison the log", () => {
    appendClaim(root, observation());
    const path = join(root, CLAIMS_FILE);
    writeFileSync(path, `${readFileSync(path, "utf-8")}{"id":"clm_torn`);
    expect(readClaims(root)).toHaveLength(1);
    appendClaim(root, observation({ statement: "After the torn write." }));
    expect(readClaims(root)).toHaveLength(2);
  });

  test("paths escaping the substrate root are refused", () => {
    expect(() => appendClaim(root, observation({ topic: "../escape" }))).not.toThrow();
    // The topic is data; the manifest path traversal is the guard that matters.
    mkdirSync(join(root, "0_SOUL"), { recursive: true });
    writeFileSync(join(root, "0_SOUL", "AXIOMS.md"), "# Axioms\n");
    expect(() => writeAttributionManifest(root, ["../outside.md"])).toThrow();
  });

  test("a second freeze refuses to overwrite the first manifest", () => {
    mkdirSync(join(root, "0_SOUL"), { recursive: true });
    writeFileSync(join(root, "0_SOUL", "AXIOMS.md"), "# Axioms\nkeep me\n");
    writeAttributionManifest(root, ["0_SOUL/AXIOMS.md"]);
    writeFileSync(join(root, "0_SOUL", "AXIOMS.md"), "# Axioms\nlost\n");
    expect(verifyAttributionManifest(root).ok).toBe(false);
    expect(() => writeAttributionManifest(root, ["0_SOUL/AXIOMS.md"])).toThrow(
      ClaimValidationError,
    );
  });
});

describe("review regressions: a dead owner's append lock is reclaimed", () => {
  test("a lock whose owner is dead is reclaimed instead of wedging the log", () => {
    appendClaim(root, observation());
    const lockPath = join(root, "_claims", ".append.lock");
    // A PID that cannot be alive: process ids are positive, so a huge value with
    // no running process is demonstrably dead. `kill(pid, 0)` fails with ESRCH.
    const deadPid = 2 ** 31 - 1;
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: deadPid, nonce: "dead-owner-nonce" }),
    );

    const appended = appendClaim(root, observation({ statement: "After a dead owner." }));

    expect(readClaims(root).map((claim) => claim.id)).toContain(appended.id);
    expect(existsSync(lockPath)).toBe(false);
  });

  test("a lock whose owner is live is never stolen", () => {
    appendClaim(root, observation());
    const lockPath = join(root, "_claims", ".append.lock");
    const liveMarker = JSON.stringify({ pid: process.pid, nonce: "live-owner-nonce" });
    writeFileSync(lockPath, liveMarker);

    expect(() => appendClaim(root, observation({ statement: "Blocked." }))).toThrow(
      ClaimLockError,
    );
    expect(readFileSync(lockPath, "utf-8")).toBe(liveMarker);
  }, 30_000);
});

describe("review regressions: concurrent writers lose nothing", () => {
  test("eight processes appending fifty claims each keep every record", async () => {
    const modulePath = join(import.meta.dir, "..", "..", "src", "substrate", "attributed-claims.ts");
    const workerSource = `
      import { appendClaim } from ${JSON.stringify(modulePath)};
      const [root, author, count] = process.argv.slice(2);
      const n = Number(count);
      for (let i = 0; i < n; i++) {
        appendClaim(root, {
          kind: "observation",
          topic: "concurrent",
          statement: author + " claim " + i,
          author,
          evidence: ["episode:concurrent-test"],
          uncertainty: "likely",
        });
      }
    `;
    const workerPath = join(root, "concurrent-worker.ts");
    writeFileSync(workerPath, workerSource);
    const workers = Array.from({ length: 8 }, (_, index) => ({
      author: `writer-${index}`,
      proc: Bun.spawn(["bun", workerPath, root, `writer-${index}`, "50"], {
        stdout: "pipe",
        stderr: "pipe",
      }),
    }));
    const exits = await Promise.all(workers.map((worker) => worker.proc.exited));
    expect(exits).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    const stored = readClaims(root);
    expect(stored).toHaveLength(400);
    expect(new Set(stored.map((claim) => claim.id)).size).toBe(400);
    for (let index = 0; index < 8; index++) {
      expect(stored.filter((claim) => claim.author === `writer-${index}`)).toHaveLength(50);
    }
  }, 60_000);
});
