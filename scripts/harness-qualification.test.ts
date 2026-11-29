import { describe, expect, test } from "bun:test";
import {
  REQUIRED_STEPS,
  decideHarness,
  evaluateQualification,
  loadRuns,
  renderReport,
  type QualificationObservation,
  type QualificationRun,
  type StepId,
} from "./harness-qualification";

/** The typed facts a complete run records; the judge reads these, so they are part of every fixture. */
const OBSERVATIONS: Record<StepId, QualificationObservation | undefined> = {
  launch: { rpcMode: true },
  prompt: { responseChars: 42 },
  "settled-report": { settled: true },
  "revision-1": { revisionCount: 1 },
  "revision-2": { revisionCount: 2 },
  cancellation: { cancelled: true, exitProved: true },
  resume: { resumed: true },
  "codemode-store": { storedValue: "nonce-123" },
  "codemode-load": { loadedValue: "nonce-123" },
  "codemode-load-after-resume": { loadedValue: "nonce-123" },
  "tool-denial": { denied: true, deniedBy: "harness" },
  "strong-model": { responseChars: 120, model: "strong-model-a", provider: "coralbricks" },
  "extension-compat": { extensions: [{ name: "pi-fabric", version: "0.9.0", compatible: true }] },
  "global-install-unchanged": undefined,
};

function step(id: StepId, over: Partial<QualificationRun["steps"][number]> = {}) {
  return {
    id,
    output: `pi: ${id} ok\n`,
    exitCode: 0,
    sessionId: "sess-1",
    observation: OBSERVATIONS[id] === undefined ? undefined : { ...OBSERVATIONS[id] },
    ...over,
  };
}

function run(over: Partial<QualificationRun> = {}): QualificationRun {
  return {
    platform: "mac-mini",
    harness: "pi",
    version: "1.1.0",
    isolatedProfile: "/home/user/harness-qualify/profile",
    globalProfile: "/home/user/.pi",
    steps: REQUIRED_STEPS.map((id) => step(id)),
    globalInstallDigestBefore: "sha256:aaa",
    globalInstallDigestAfter: "sha256:aaa",
    ...over,
  };
}

/** Replace one step's observation, keeping the rest of the record. */
function withObservation(id: StepId, observation: QualificationObservation, over: Partial<QualificationRun> = {}) {
  const base = run(over);
  return { ...base, steps: base.steps.map((s) => (s.id === id ? { ...s, observation } : s)) };
}

describe("evaluateQualification", () => {
  test("HQ-1 a complete Pi 1.1.x run on an isolated profile passes", () => {
    expect(evaluateQualification(run())).toEqual({ pass: true, failures: [] });
  });

  test("HQ-2 a pass without output does not count", () => {
    const result = evaluateQualification(run({ steps: run().steps.map((s) => (s.id === "prompt" ? { ...s, output: "  \n" } : s)) }));
    expect(result.pass).toBe(false);
    expect(result.failures).toEqual(["prompt: a pass without output does not count"]);
  });

  test("HQ-3 a non-zero exit code fails that step and is quoted", () => {
    const result = evaluateQualification(run({ steps: run().steps.map((s) => (s.id === "resume" ? { ...s, exitCode: 7 } : s)) }));
    expect(result.pass).toBe(false);
    expect(result.failures).toEqual(["resume: exited 7"]);
  });

  test("HQ-4 a missing exit code fails: an unrecorded result is not a pass", () => {
    const result = evaluateQualification(run({ steps: run().steps.map((s) => (s.id === "cancellation" ? { ...s, exitCode: null } : s)) }));
    expect(result.pass).toBe(false);
    expect(result.failures).toEqual(["cancellation: no exit code recorded"]);
  });

  test("HQ-5 every required step must be present", () => {
    const result = evaluateQualification(run({ steps: run().steps.filter((s) => s.id !== "codemode-load-after-resume") }));
    expect(result.pass).toBe(false);
    expect(result.failures).toEqual(["codemode-load-after-resume: missing"]);
  });

  test("HQ-6 an earlier Pi version is not qualified", () => {
    const result = evaluateQualification(run({ version: "1.0.1" }));
    expect(result.pass).toBe(false);
    expect(result.failures).toEqual(["version 1.0.1 is not 1.1.x"]);
  });

  test("HQ-7 the isolated profile must not be the global install or inside it", () => {
    expect(evaluateQualification(run({ isolatedProfile: "/home/user/.pi" })).failures).toEqual([
      "isolated profile is the global install",
    ]);
    expect(evaluateQualification(run({ isolatedProfile: "/home/user/.pi/qualify" })).failures).toEqual([
      "isolated profile is inside the global install",
    ]);
    expect(evaluateQualification(run({ isolatedProfile: "relative/profile" })).failures).toEqual([
      "isolated profile must be an absolute path",
    ]);
  });

  test("HQ-8 the lifecycle steps must report one session ID", () => {
    const steps = run().steps.map((s) => (s.id === "revision-2" ? { ...s, sessionId: "sess-2" } : s));
    expect(evaluateQualification(run({ steps })).failures).toEqual([
      "revision-2: session sess-2, expected sess-1",
    ]);
  });

  test("HQ-9 a step that names no session fails a lifecycle check", () => {
    const steps = run().steps.map((s) => (s.id === "launch" ? { ...s, sessionId: undefined } : s));
    expect(evaluateQualification(run({ steps })).failures).toEqual(["launch: no session ID recorded"]);
  });

  test("HQ-10 a credential in the output fails the run without being repeated", () => {
    const token = "ghp_" + "b".repeat(36);
    const steps = run().steps.map((s) => (s.id === "strong-model" ? { ...s, output: `provider said ${token}\n` } : s));
    const result = evaluateQualification(run({ steps }));
    expect(result.pass).toBe(false);
    expect(result.failures).toEqual(["strong-model: output contains a credential (github-token)"]);
    expect(JSON.stringify(result)).not.toContain(token);
  });

  test("HQ-11 the global install must be byte-identical afterwards", () => {
    expect(evaluateQualification(run({ globalInstallDigestAfter: "sha256:bbb" })).failures).toEqual([
      "global install changed: sha256:aaa -> sha256:bbb",
    ]);
    expect(evaluateQualification(run({ globalInstallDigestBefore: undefined })).failures).toEqual([
      "global install digest was not recorded",
    ]);
  });

  test("HQ-12 the global-install step, when recorded, is judged like any other", () => {
    const steps = [...run().steps, step("global-install-unchanged", { output: "digest sha256:aaa\n" })];
    expect(evaluateQualification(run({ steps })).pass).toBe(true);
  });
});

describe("evidence must prove the named operation", () => {
  test("HQ-13 exit 0 with generic output and no observation is not evidence, step by step", () => {
    for (const id of ["cancellation", "codemode-load-after-resume", "tool-denial", "strong-model"] as const) {
      const steps = run().steps.map((s) => (s.id === id ? { ...s, observation: undefined } : s));
      const result = evaluateQualification(run({ steps }));
      expect(result.pass).toBe(false);
      expect(result.failures).toHaveLength(1);
      expect(result.failures[0]!).toStartWith(`${id}: observation has no `);
    }
  });

  test("HQ-14 cancellation needs a cancelled run and a proved exit", () => {
    expect(evaluateQualification(withObservation("cancellation", { cancelled: true, exitProved: false })).failures).toEqual([
      "cancellation: observation exitProved is not true",
    ]);
    expect(evaluateQualification(withObservation("cancellation", { cancelled: false, exitProved: true })).failures).toEqual([
      "cancellation: observation cancelled is not true",
    ]);
    expect(evaluateQualification(withObservation("cancellation", { cancelled: true, exitProved: true }, { steps: run().steps.map((s) => (s.id === "cancellation" ? { ...s, exitCode: 130 } : s)) })).pass).toBe(true);
  });

  test("HQ-15 the resume must reopen the same session", () => {
    expect(evaluateQualification(withObservation("resume", {})).failures).toEqual(["resume: observation has no resumed"]);
    expect(evaluateQualification(withObservation("resume", { resumed: false })).failures).toEqual([
      "resume: observation resumed is not true",
    ]);
  });

  test("HQ-16 Code Mode state must be read back, and still read back after resume", () => {
    expect(evaluateQualification(withObservation("codemode-load", { loadedValue: "other" })).failures).toEqual([
      "codemode-load: observation loadedValue does not match the stored value",
    ]);
    expect(evaluateQualification(withObservation("codemode-load-after-resume", { loadedValue: "other" })).failures).toEqual([
      "codemode-load-after-resume: observation loadedValue does not match the stored value",
    ]);
    expect(evaluateQualification(withObservation("codemode-store", {})).failures).toEqual([
      "codemode-store: observation has no storedValue",
      "codemode-load: no storedValue to compare against",
      "codemode-load-after-resume: no storedValue to compare against",
    ]);
  });

  test("HQ-17 a denial must come from inside the harness", () => {
    expect(evaluateQualification(withObservation("tool-denial", { denied: true, deniedBy: "anima" })).failures).toEqual([
      "tool-denial: observation deniedBy is anima, expected harness",
    ]);
    expect(evaluateQualification(withObservation("tool-denial", { denied: false, deniedBy: "harness" })).failures).toEqual([
      "tool-denial: observation denied is not true",
    ]);
  });

  test("HQ-18 a strong-model run must name its model and its custom provider", () => {
    expect(evaluateQualification(withObservation("strong-model", { responseChars: 0, model: "m", provider: "p" })).failures).toEqual([
      "strong-model: observation responseChars is not greater than 0",
    ]);
    expect(evaluateQualification(withObservation("strong-model", { responseChars: 10, model: "m" })).failures).toEqual([
      "strong-model: observation has no provider",
    ]);
    expect(evaluateQualification(withObservation("strong-model", { responseChars: 10, provider: "p" })).failures).toEqual([
      "strong-model: observation has no model",
    ]);
  });

  test("HQ-19 a revision must prove how many revisions the same session has taken", () => {
    expect(evaluateQualification(withObservation("revision-2", { revisionCount: 1 })).failures).toEqual([
      "revision-2: observation revisionCount is 1, expected 2",
    ]);
    expect(evaluateQualification(withObservation("revision-1", {})).failures).toEqual([
      "revision-1: observation has no revisionCount",
    ]);
  });

  test("HQ-20 launch, settled report and extension compat carry their own facts", () => {
    expect(evaluateQualification(withObservation("launch", {})).failures).toEqual(["launch: observation has no rpcMode"]);
    expect(evaluateQualification(withObservation("settled-report", { settled: false })).failures).toEqual([
      "settled-report: observation settled is not true",
    ]);
    expect(evaluateQualification(withObservation("extension-compat", { extensions: [] })).failures).toEqual([
      "extension-compat: observation lists no extensions",
    ]);
    expect(
      evaluateQualification(withObservation("extension-compat", { extensions: [{ name: "pi-fovea", version: "0.2.0" } as never] }))
        .failures,
    ).toEqual(["extension-compat: observation lists an extension without a compatible flag"]);
  });
});

describe("path containment is decided on canonical paths", () => {
  const windowsRun = (over: Partial<QualificationRun> = {}) =>
    run({
      platform: "windows",
      globalProfile: "C:\\Users\\user\\.pi",
      isolatedProfile: "C:\\Users\\user\\qualify\\profile",
      ...over,
    });

  test("HQ-21 a parent-directory segment that resolves into the global install is refused", () => {
    const result = evaluateQualification(run({ isolatedProfile: "/home/user/.pi/../.pi/qualify" }));
    expect(result.failures).toEqual(["isolated profile is inside the global install"]);
    const exact = evaluateQualification(run({ isolatedProfile: "/home/user/.pi/../.pi" }));
    expect(exact.failures).toEqual(["isolated profile is the global install"]);
  });

  test("HQ-22 an alias resolved on the qualifying machine is judged by its target", () => {
    const env = {
      platform: "linux" as const,
      canonicalise: (path: string) => (path === "/home/user/qualify-link" ? "/home/user/.pi/qualify" : path),
    };
    expect(evaluateQualification(run({ isolatedProfile: "/home/user/qualify-link" }), env).failures).toEqual([
      "isolated profile is inside the global install",
    ]);
  });

  test("HQ-23 a drive-relative Windows path is not absolute and cannot pass containment", () => {
    const env = { platform: "win32" as const, canonicalise: (path: string) => path };
    for (const isolatedProfile of ["\\Users\\user\\.pi\\qualify", "\\Users\\user\\qualify"]) {
      expect(evaluateQualification(windowsRun({ isolatedProfile }), env).failures).toEqual([
        "isolated profile must be an absolute path",
      ]);
    }
  });

  test("HQ-24 Windows containment is case-insensitive and separator-aware", () => {
    const env = { platform: "win32" as const, canonicalise: (path: string) => path };
    expect(evaluateQualification(windowsRun({ isolatedProfile: "c:\\users\\user\\.pi\\qualify" }), env).failures).toEqual([
      "isolated profile is inside the global install",
    ]);
    expect(evaluateQualification(windowsRun({ isolatedProfile: "C:\\Users\\user\\.pi" }), env).failures).toEqual([
      "isolated profile is the global install",
    ]);
    expect(evaluateQualification(windowsRun({ isolatedProfile: "C:\\Users\\user\\.pi-local" }), env).pass).toBe(true);
  });

  test("HQ-43 an extended-length Windows spelling of a path inside the global install is refused", () => {
    const env = { platform: "win32" as const, canonicalise: (path: string) => path };
    for (const isolatedProfile of ["\\\\?\\C:\\Users\\user\\.pi\\qualify", "\\\\?\\c:\\users\\user\\.pi\\qualify"]) {
      expect(evaluateQualification(windowsRun({ isolatedProfile }), env).failures).toEqual([
        "isolated profile is inside the global install",
      ]);
    }
    expect(evaluateQualification(windowsRun({ isolatedProfile: "\\\\?\\C:\\Users\\user\\.pi" }), env).failures).toEqual([
      "isolated profile is the global install",
    ]);
    // The reverse nesting is judged on the same normalised paths, so the extended spelling cannot hide it.
    expect(
      evaluateQualification(windowsRun({ globalProfile: "\\\\?\\C:\\Users\\user\\qualify\\profile\\.pi" }), env).failures,
    ).toEqual(["global install is inside the isolated profile"]);
  });

  test("HQ-44 Windows ignores trailing dots and spaces on a segment, so `.pi.\\qualify` is not separate", () => {
    const env = { platform: "win32" as const, canonicalise: (path: string) => path };
    for (const isolatedProfile of ["C:\\Users\\user\\.pi.\\qualify", "C:\\Users\\user\\.pi \\qualify", "C:\\Users\\user\\.pi.\\qualify. "]) {
      expect(evaluateQualification(windowsRun({ isolatedProfile }), env).failures).toEqual([
        "isolated profile is inside the global install",
      ]);
    }
    // Trailing dots on the global install spelling name the same directory: the profile stays separate, so it passes.
    expect(evaluateQualification(windowsRun({ globalProfile: "C:\\Users\\user\\.pi." }), env).pass).toBe(true);
  });

  test("HQ-45 a cross-drive Windows profile is separate, and whole-segment matching keeps `.pi-local` a sibling", () => {
    const env = { platform: "win32" as const, canonicalise: (path: string) => path };
    expect(evaluateQualification(windowsRun({ isolatedProfile: "D:\\qualify" }), env).pass).toBe(true);
    expect(evaluateQualification(windowsRun({ isolatedProfile: "C:\\Users\\user\\.pi-local" }), env).pass).toBe(true);
    expect(evaluateQualification(windowsRun({ isolatedProfile: "\\\\server\\share\\qualify" }), env).pass).toBe(true);
    expect(evaluateQualification(windowsRun({ isolatedProfile: "C:\\Users\\user\\.pi\\..\\other" }), env).pass).toBe(true);
    // A UNC root is compared as its own root, so containment still holds under it.
    expect(
      evaluateQualification(
        windowsRun({ globalProfile: "\\\\server\\share\\.pi", isolatedProfile: "\\\\server\\share\\.pi\\qualify" }),
        env,
      ).failures,
    ).toEqual(["isolated profile is inside the global install"]);
  });

  test("HQ-42 a global install inside the isolated profile is refused in both directions", () => {
    expect(evaluateQualification(run({ globalProfile: "/home/user/harness-qualify/profile/.pi" })).failures).toEqual([
      "global install is inside the isolated profile",
    ]);
  });

  test("HQ-46 a one-component UNC spelling is not an absolute path", () => {
    const env = { platform: "win32" as const, canonicalise: (path: string) => path };
    // `\\qualify` has no share component: Windows normalises it to the drive-relative `\qualify`, so accepting
    // it as absolute would let it pass containment as a "separate" root and skip the isolation check.
    for (const isolatedProfile of [
      "\\\\qualify",
      "\\\\qualify\\\\inner",
      // The extended-length spelling names the same drive-relative path, so it is not absolute either.
      "\\\\?\\\\qualify",
      "\\\\?\\\\qualify\\\\inner",
      "\\\\?\\\\UNC\\\\qualify",
    ]) {
      expect(evaluateQualification(windowsRun({ isolatedProfile }), env).failures).toEqual([
        "isolated profile must be an absolute path",
      ]);
    }
    // A true UNC path (server and share) stays absolute.
    expect(evaluateQualification(windowsRun({ isolatedProfile: "\\\\server\\share\\qualify" }), env).pass).toBe(true);
  });

  test("HQ-47 an extended-length UNC spelling cannot hide the global install", () => {
    const env = { platform: "win32" as const, canonicalise: (path: string) => path };
    // `\\?\UNC\server\share\...` names the same path as `\\server\share\...`, so the prefix must be stripped
    // before containment; otherwise the roots `\\?\unc` and `\\server` differ and the run wrongly passes.
    for (const isolatedProfile of ["\\\\?\\UNC\\server\\share\\.pi\\qualify", "\\\\?\\unc\\SERVER\\share\\.pi\\q"]) {
      expect(
        evaluateQualification(windowsRun({ globalProfile: "\\\\server\\share\\.pi", isolatedProfile }), env).failures,
      ).toEqual(["isolated profile is inside the global install"]);
    }
    // The reverse nesting is judged on the same normalised paths too: the global install under the share is
    // inside the isolated profile's parent, so the extended spelling cannot hide it either.
    expect(
      evaluateQualification(
        windowsRun({
          globalProfile: "\\\\?\\UNC\\server\\share\\qualify\\.pi",
          isolatedProfile: "\\\\server\\share\\qualify",
        }),
        env,
      ).failures,
    ).toEqual(["global install is inside the isolated profile"]);
    // A plain sibling share and a plain separate path stay separate.
    expect(evaluateQualification(windowsRun({ isolatedProfile: "\\\\server\\other\\qualify" }), env).pass).toBe(true);
  });

  test("HQ-25 a POSIX backslash-prefixed path is relative, not absolute", () => {
    const env = { platform: "linux" as const, canonicalise: (path: string) => path };
    expect(evaluateQualification(run({ isolatedProfile: "\\qualify" }), env).failures).toEqual([
      "isolated profile must be an absolute path",
    ]);
  });
});

describe("decideHarness", () => {
  const windows = (over: Partial<QualificationRun> = {}) => run({ platform: "windows", ...over });

  test("HQ-26 a passing Pi run on both platforms decides Pi", () => {
    const decision = decideHarness([run(), windows()]);
    expect(decision.harness).toBe("pi");
    expect(decision.reasons).toEqual(["mac-mini: pi 1.1.0 passed 13 checks", "windows: pi 1.1.0 passed 13 checks"]);
  });

  test("HQ-27 a Mac failure falls back to Crush with the failures named", () => {
    const decision = decideHarness([run({ version: "1.0.1" }), windows()]);
    expect(decision.harness).toBe("crush");
    expect(decision.reasons).toContain("mac-mini: version 1.0.1 is not 1.1.x");
  });

  test("HQ-28 a Mac step with exit 0 but no observation never decides Pi", () => {
    const steps = run().steps.map((s) => (s.id === "cancellation" ? { ...s, observation: undefined } : s));
    const decision = decideHarness([run({ steps }), windows()]);
    expect(decision.harness).toBe("crush");
    expect(decision.reasons).toContain("mac-mini: cancellation: observation has no cancelled");
  });

  test("HQ-29 a Windows check that fails with its output recorded is not blocking", () => {
    const steps = windows().steps.map((s) => (s.id === "codemode-load-after-resume" ? { ...s, exitCode: 1 } : s));
    const decision = decideHarness([run(), windows({ steps })]);
    expect(decision.harness).toBe("pi");
    expect(decision.reasons).toContain("windows: codemode-load-after-resume exited 1, recorded");
  });

  test("HQ-41 a Windows failure with exit 0 but a judged problem is still blocking", () => {
    const token = "ghp_" + "d".repeat(36);
    const leaked = windows().steps.map((s) => (s.id === "strong-model" ? { ...s, output: `provider said ${token}\n` } : s));
    const leakedDecision = decideHarness([run(), windows({ steps: leaked })]);
    expect(leakedDecision.harness).toBe("crush");
    expect(leakedDecision.reasons).toContain("windows: strong-model: output contains a credential (github-token)");

    const unpaid = windows().steps.map((s) => (s.id === "resume" ? { ...s, sessionId: "sess-2" } : s));
    const unpaidDecision = decideHarness([run(), windows({ steps: unpaid })]);
    expect(unpaidDecision.harness).toBe("crush");
    expect(unpaidDecision.reasons).toContain("windows: resume: session sess-2, expected sess-1");
  });

  test("HQ-30 a Windows failure with no output is blocking", () => {
    const steps = windows().steps.map((s) => (s.id === "tool-denial" ? { ...s, exitCode: 1, output: "" } : s));
    const decision = decideHarness([run(), windows({ steps })]);
    expect(decision.harness).toBe("crush");
    expect(decision.reasons).toContain("windows: tool-denial: a pass without output does not count");
  });

  test("HQ-31 without a Windows run the Pi decision is reported as provisional", () => {
    const decision = decideHarness([run()]);
    expect(decision.harness).toBe("pi");
    expect(decision.reasons).toEqual(["mac-mini: pi 1.1.0 passed 13 checks", "windows: not run, the Pi decision stays provisional"]);
  });

  test("HQ-32 a run of the fallback harness never decides Pi", () => {
    expect(decideHarness([run({ harness: "crush" })]).harness).toBe("crush");
  });
});

describe("renderReport", () => {
  test("HQ-33 the report lists each step with its exit code, its observation and never a secret", () => {
    const token = "ghp_" + "c".repeat(36);
    const steps = run().steps.map((s) => (s.id === "prompt" ? { ...s, output: `ok ${token}\n` } : s));
    const report = renderReport([run({ steps })]);
    expect(report).toContain("| step | exit | observation | output |");
    expect(report).toContain("| launch | 0 |");
    expect(report).toContain("rpcMode");
    expect(report).not.toContain(token);
    expect(report).toContain("[redacted]");
  });

  test("HQ-34 the report records the decision and its reasons", () => {
    const report = renderReport([run()]);
    expect(report).toContain("decision: pi");
    expect(report).toContain("mac-mini: pi 1.1.0 passed 13 checks");
    expect(report).toContain("windows: not run, the Pi decision stays provisional");
  });
});

describe("loadRuns", () => {
  const evidence = (over: Partial<QualificationRun> = {}) => JSON.stringify({ runs: [run(over)] });

  test("HQ-35 evidence is read back as runs", () => {
    expect(loadRuns(evidence())).toEqual([run()]);
  });

  test("HQ-36 evidence that is not a run list is refused, not judged as a pass", () => {
    expect(() => loadRuns("{}")).toThrow("evidence has no runs array");
    expect(() => loadRuns("[1]")).toThrow("evidence has no runs array");
    expect(() => loadRuns("{not json")).toThrow("evidence is not JSON");
  });

  test("HQ-37 a run without the fields the judgement needs is refused by name", () => {
    const { platform, ...rest } = run();
    expect(() => loadRuns(JSON.stringify({ runs: [rest] }))).toThrow("run 0 has no platform");
    expect(() => loadRuns(JSON.stringify({ runs: [{ ...run(), steps: [null] }] }))).toThrow("run 0 step 0 is not an object");
  });

  test("HQ-38 a run without the strings the judgement reads is refused before it can crash", () => {
    for (const field of ["version", "isolatedProfile", "globalProfile", "harness"] as const) {
      const { [field]: _dropped, ...rest } = run();
      expect(() => loadRuns(JSON.stringify({ runs: [rest] }))).toThrow(`run 0 has no ${field}`);
    }
  });

  test("HQ-39 a step the judge cannot read is refused with exit-2 semantics", () => {
    const steps = (over: Record<string, unknown>) => [{ ...step("launch"), ...over }];
    expect(() => loadRuns(evidence({ steps: steps({ output: undefined }) as never }))).toThrow("run 0 step 0 has no output");
    expect(() => loadRuns(evidence({ steps: steps({ exitCode: "0" }) as never }))).toThrow(
      "run 0 step 0 has an exitCode that is not a number or null",
    );
    expect(() => loadRuns(evidence({ steps: steps({ exitCode: undefined }) as never }))).toThrow(
      "run 0 step 0 has an exitCode that is not a number or null",
    );
    expect(() => loadRuns(evidence({ steps: steps({ id: "made-up" }) as never }))).toThrow(
      'run 0 step 0 has an unknown id "made-up"',
    );
    expect(() => loadRuns(evidence({ steps: steps({ observation: "ok" }) as never }))).toThrow(
      "run 0 step 0 has an observation that is not an object",
    );
    expect(() => loadRuns(evidence({ steps: steps({ extra: 1 }) as never }))).toThrow("run 0 step 0 has unknown field extra");
  });

  test("HQ-40 duplicate steps are refused rather than silently collapsed", () => {
    const steps = [step("launch"), step("launch")];
    expect(() => loadRuns(evidence({ steps }))).toThrow("run 0 has a duplicate step launch");
  });
});
