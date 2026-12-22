/**
 * Real sandbox for the bash tool at `enforce: block` (anima #755).
 *
 * macOS Seatbelt through `sandbox-exec`: writes are limited to the policy's allowed roots plus a per-run
 * temporary directory, and reads of the secret locations the work sandbox denies fail. Network is unchanged.
 * Fail closed: when no sandbox can be established, `prepareBashSandbox` returns an error and the caller
 * must not run the command. The policy regexes stay as a second layer.
 */
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolPolicy } from "../config/types";
import { defaultDenyReadRoots, probeSandbox, sandboxCommand, type ProbeResult } from "../work/sandbox";

export interface BashSandbox {
  /** Wraps an argv so it runs under the sandbox. */
  wrap(argv: string[]): string[];
  /** The per-run temporary directory, for TMPDIR. */
  tmpDir: string;
  /** Removes the per-run temporary directory. */
  dispose(): void;
}

export type BashSandboxResult = { ok: true; sandbox: BashSandbox } | { ok: false; reason: string };

let cachedProbe: ProbeResult | undefined;

/** The probe runs real commands, so it runs once per process. Tests can reset it. */
export function resetBashSandboxProbe(): void {
  cachedProbe = undefined;
}

export interface BashSandboxDeps {
  platform?: NodeJS.Platform;
  probe?: () => ProbeResult;
  denyReadRoots?: () => string[];
}

export function prepareBashSandbox(policy: ToolPolicy, deps: BashSandboxDeps = {}): BashSandboxResult {
  const platform = deps.platform ?? process.platform;
  if (platform !== "darwin") {
    return { ok: false, reason: `no bash sandbox on ${platform}; bash is refused at enforce: block` };
  }
  let probe: ProbeResult;
  if (deps.probe) probe = deps.probe();
  else probe = cachedProbe ??= probeSandbox();
  if (!probe.ok) return { ok: false, reason: `bash sandbox unavailable: ${probe.reason}` };

  const roots = policy.allowedRoots.filter((root) => existsSync(root));
  let tmpDir: string;
  try {
    tmpDir = realpathSync(mkdtempSync(join(tmpdir(), "anima-bash-")));
  } catch (error) {
    return { ok: false, reason: `bash sandbox unavailable: ${(error as Error).message}` };
  }
  const profile = { writableRoots: [...roots, tmpDir], denyReadRoots: (deps.denyReadRoots ?? defaultDenyReadRoots)(), allowNetwork: true };
  try {
    sandboxCommand(profile, ["true"]);
  } catch (error) {
    rmSync(tmpDir, { recursive: true, force: true });
    return { ok: false, reason: `bash sandbox unavailable: ${(error as Error).message}` };
  }
  return {
    ok: true,
    sandbox: {
      wrap: (argv) => sandboxCommand(profile, argv),
      tmpDir,
      dispose: () => rmSync(tmpDir, { recursive: true, force: true }),
    },
  };
}
