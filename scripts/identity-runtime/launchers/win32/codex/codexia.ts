/**
 * codexia (Windows), the half that cannot be written in cmd: turn the prepared identity
 * projection into Codex developer instructions and start the codex binary.
 *
 * `codexia.cmd` owns the environment checks (`AGENT_NAME`, `AGENT_IDENTITY_FILE` present,
 * readable, non-empty) and calls this with the identity path followed by the untouched codex
 * arguments. This keeps the same contract as the POSIX launcher — identity first, then the host
 * arguments unchanged — while dropping the parts that only made sense on macOS (pgrep, the
 * remote-control daemon, the patched-binary default).
 *
 * Transport: on the main host the projection rides on the command line as
 * `-c developer_instructions='''…'''`. That cannot work here. Windows gives the whole command
 * line 32,767 characters through CreateProcess (and 8,191 when a `.cmd` shim is started through
 * `cmd.exe /c`), while the real projections on the fleet are 18k–37k characters: aria and aura do
 * not fit at all, and no launcher change can make them fit. So the projection goes to a file —
 * Codex's own profile layer, `${CODEX_HOME}/<name>.config.toml` — and only the profile *name*
 * travels on the command line. Same developer instructions, a few dozen characters of argv.
 *
 * What is preserved from the POSIX contract is therefore everything observable: the projection
 * reaches Codex as developer instructions, the remaining arguments pass through untouched, the
 * harness exit code is the command's exit code, and nothing starts unless the identity is present,
 * readable and non-empty. A literal TOML string cannot hold its own `'''` delimiter, so a
 * projection that does is refused before Codex starts — identical to the POSIX launcher.
 *
 * One difference is measurable and is not papered over: `-p` is accepted by fewer subcommands than
 * the POSIX `-c` transport. Measured on 0.135.0 and 0.177.3, a profile applies to the commands the
 * gate names — bare `codex`, `exec`, `review`, `resume`, `fork`, `queue`, `archive`, `delete`,
 * `unarchive`, `mcp`, `sandbox`, `migrate-nfs-db` and `debug prompt-input` — and every other
 * subcommand that Codex does not answer before validation exits 1 with "--profile only applies to
 * runtime commands" (`features list`, `login status`, `completion`, `doctor`, `plugin`, `update`,
 * `cloud`, and both `app-server` and `exec-server`). `codex --help` and `codex --version` are
 * unaffected, because clap answers them first.
 *
 * `app-server` and `exec-server` are the honest exception to "every refused subcommand is one that
 * never carries an identity": both do serve sessions, and `-c` reaches them (measured: `app-server`
 * exits 0 under `-c`, exit 1 under `-p`, on both versions). So the narrowing is real and is not
 * argued away. It does not change what this launcher is for — `agent-loader launch` starts an
 * interactive harness, while the daemon that serves other clients is started by its own supervisor,
 * outside the loader — but the failure mode is what has to be right: an invocation the profile
 * cannot carry is refused by Codex with an explicit message, rather than started identity-less or
 * made to run by silently dropping `-p`. The profile remains the transport because it is the only
 * one that layers onto a shared `CODEX_HOME`, so the agent keeps its auth, sessions and MCP servers;
 * a per-agent `CODEX_HOME` would carry identity into every subcommand but would also isolate that
 * state, which is a different change.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, win32 as win32Path } from "node:path";
import { buildSpawnCommand } from "../../../agent-loader.ts";

export const EXIT_USAGE = 64;
export const EXIT_FAIL = 1;

/** Codex reads the selected profile from `${CODEX_HOME}/<name>.config.toml`. */
export const PROFILE_SUFFIX = ".config.toml";
/** Directory Codex uses when `CODEX_HOME` is unset, relative to the user profile. */
export const DEFAULT_CODEX_HOME = ".codex";

/** Flags that would select another profile, which would silently replace the identity. */
const PROFILE_FLAGS = ["-p", "--profile"];
const CONFIG_FLAGS = ["-c", "--config"];

/**
 * Refuse a projection past this size. Not a Windows limit — the projection is a file here and
 * nothing about it reaches a command line — but a pathology guard: the largest real projection
 * measured on the fleet is 36,875 characters, so 1 MiB leaves ~30x of headroom while still
 * failing closed on a truncated download or a runaway fetch rather than loading it into a session.
 */
export const MAX_CONTEXT_CHARS = 1024 * 1024;

export class LauncherError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The profile name is derived from the agent, so it has to obey Codex's own profile rule:
 * a plain name of ASCII alphanumerics, `_` and `-`. The roster already guarantees that for real
 * agents; this keeps a hand-run launcher from writing a file it could never select again.
 */
export function profileName(agent: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(agent)) {
    throw new LauncherError(
      EXIT_FAIL,
      `codexia: AGENT_NAME is not a usable profile name (letters, digits, '_' and '-' only): ${agent}`,
    );
  }
  return `codexia-${agent}`;
}

/** `${CODEX_HOME}/<profile>.config.toml`; `CODEX_HOME` wins, else `%USERPROFILE%\.codex`. */
export function profilePath(
  profile: string,
  env: Record<string, string | undefined>,
  pathApi: Pick<typeof win32Path, "join"> = win32Path,
): string {
  const home = env.CODEX_HOME || pathApi.join(env.USERPROFILE ?? env.HOME ?? "", DEFAULT_CODEX_HOME);
  return pathApi.join(home, `${profile}${PROFILE_SUFFIX}`);
}

/**
 * Reads the projection byte for byte; a trailing newline is part of the identity, not noise.
 */
export function readContext(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new LauncherError(EXIT_FAIL, `codexia: unreadable context: ${path} (${reason})`);
  }
}

/** Fails closed on anything that would start Codex with a wrong or empty identity. */
export function validateContext(context: string, path: string): void {
  if (context.length === 0) {
    throw new LauncherError(EXIT_FAIL, `codexia: identity is empty: ${path}`);
  }
  if (context.length > MAX_CONTEXT_CHARS) {
    throw new LauncherError(
      EXIT_FAIL,
      `codexia: identity is too large: ${path} (${context.length} chars, limit ${MAX_CONTEXT_CHARS})`,
    );
  }
  if (context.includes("'''")) {
    throw new LauncherError(EXIT_FAIL, "codexia: context contains TOML literal delimiter (''')");
  }
  // A TOML multiline literal string forbids control characters other than tab and newline (a CR
  // is only allowed as part of CRLF). Such a profile would not parse, and Codex starts without
  // an identity and without an error when the profile is unusable.
  // eslint-disable-next-line no-control-regex
  const bad = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]|\r(?!\n)/.exec(context);
  if (bad) {
    throw new LauncherError(
      EXIT_FAIL,
      `codexia: identity contains a character a TOML literal string cannot hold (U+${bad[0].charCodeAt(0).toString(16).padStart(4, "0")}): ${path}`,
    );
  }
}

/**
 * The profile layer as Codex reads it. A multiline *literal* string, so backslashes in Windows
 * paths pass through verbatim and nothing needs escaping; the only refused character sequence is
 * the delimiter itself, which `validateContext` already rejected.
 */
export function renderProfile(context: string): string {
  return `developer_instructions = '''${context}'''\n`;
}

/**
 * Writes the profile next to its final name and renames it into place, so a Codex started while
 * a refresh is in flight never reads a half-written projection.
 *
 * Reads the result back before returning. Codex does **not** fail when the selected profile file
 * is missing: `codex -p <name>` with no `<name>.config.toml` starts normally and simply has no
 * identity (measured on 0.135.0 — exit 0, identity absent, no warning). A write that landed
 * somewhere other than the directory Codex reads would therefore start the harness with no
 * identity and no error at all. The read-back is the only place this launcher can catch that,
 * so it is a fail-closed check rather than a redundant one.
 */
export function writeProfile(path: string, toml: string): void {
  // Native dirname: the path is a real path on the host this runs on, regardless of whose
  // separator rules produced it in `profilePath`.
  const dir = dirname(path);
  const temp = `${path}.${process.pid}.tmp`;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(temp, toml, "utf8");
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    const reason = error instanceof Error ? error.message : String(error);
    throw new LauncherError(EXIT_FAIL, `codexia: cannot write the profile layer: ${path} (${reason})`);
  }
  let written: string;
  try {
    written = readFileSync(path, "utf8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new LauncherError(EXIT_FAIL, `codexia: the profile layer did not survive the write: ${path} (${reason})`);
  }
  if (written !== toml) {
    throw new LauncherError(EXIT_FAIL, `codexia: the profile layer does not match the identity: ${path}`);
  }
}

/** The exact argv Codex receives: the profile selector, then every host argument, untouched. */
export function buildCodexArgs(profile: string, hostArgs: string[]): string[] {
  return ["-p", profile, ...hostArgs];
}

/**
 * A host argument that selects its own profile would replace the identity silently, and Codex
 * rejects a repeated `-p`. Refusing is the only honest outcome: the identity cannot win.
 */
export function assertNoProfileOverride(hostArgs: string[]): void {
  for (const [index, arg] of hostArgs.entries()) {
    if (index > 0 && hostArgs[index - 1] === "--") continue;
    if (arg === "--") return;
    if (PROFILE_FLAGS.includes(arg)) {
      throw new LauncherError(
        EXIT_FAIL,
        `codexia: the arguments already select a profile (${arg}); the identity profile cannot also apply`,
      );
    }
    // Attached short form (-pfoo, -p=foo) and the long form with a value.
    if (arg.startsWith("--profile=") || /^-p./.test(arg)) {
      throw new LauncherError(
        EXIT_FAIL,
        `codexia: the arguments already select a profile (${arg}); the identity profile cannot also apply`,
      );
    }
    // A config override can select a profile too: `-c profile=x`, `--config profile=x`,
    // `--config=profile=x`, `-cprofile=x`.
    const attached = /^(?:--config=|-c)(.+)$/.exec(arg)?.[1];
    const value = CONFIG_FLAGS.includes(arg) ? hostArgs[index + 1] : attached;
    if (value !== undefined && /^\s*profile\s*=/.test(value)) {
      throw new LauncherError(
        EXIT_FAIL,
        `codexia: the arguments already select a profile (${arg}); the identity profile cannot also apply`,
      );
    }
  }
}

/**
 * The npm layout the Windows host actually has: `codex` on PATH is a `.cmd` shim (with a `.ps1`
 * twin) that runs `node ...\@openai\codex\bin\codex.js`, and the native binary lives inside the
 * platform package next to it. Returns the vendor roots to probe, given a shim's directory.
 */
function npmVendorRoots(shimDir: string, pathApi: Pick<typeof win32Path, "join">): string[] {
  const base = pathApi.join(shimDir, "node_modules", "@openai", "codex", "node_modules", "@openai");
  return ["codex-win32-x64", "codex-win32-arm64"].map((pkg) =>
    pathApi.join(base, pkg, "vendor"),
  );
}

/** The shim names npm puts on PATH; either one means the native binary is next to it. */
const NPM_SHIMS = ["codex.cmd", "codex.ps1"] as const;

/** The vendor packages name one triple each; probe every triple directory that exists. */
const VENDOR_TRIPLES = ["x86_64-pc-windows-msvc", "aarch64-pc-windows-msvc"] as const;

/**
 * Splits Windows `PATH` on `;` outside double quotes and removes wrapping quotes. A quote with
 * no closing partner is kept as a literal character, so it cannot merge the rest of PATH.
 */
export function splitWindowsPath(pathEnv: string): string[] {
  const dirs: string[] = [];
  let current = "";
  let quoteStart = -1; // index in `current` of the open quote, or -1
  for (const ch of pathEnv) {
    if (ch === '"') {
      if (quoteStart < 0) {
        quoteStart = current.length;
        current += ch;
      } else {
        current = current.slice(0, quoteStart) + current.slice(quoteStart + 1);
        quoteStart = -1;
      }
      continue;
    }
    if (ch === ";" && quoteStart < 0) {
      if (current.length > 0) dirs.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (quoteStart >= 0) {
    // Unbalanced: the open quote is literal, and the text after it splits normally.
    const tail = current.slice(quoteStart + 1);
    const head = current.slice(0, quoteStart + 1);
    const parts = tail.split(";");
    parts[0] = head + parts[0];
    for (const part of parts) if (part.length > 0) dirs.push(part);
  } else if (current.length > 0) dirs.push(current);
  return dirs;
}

/**
 * Finds the codex binary.
 *
 * `CODEXIA_BIN` wins and is trusted as given: the operator states which binary to run.
 *
 * Otherwise only a **native** `.exe` is acceptable. A `.cmd`/`.bat`/`.ps1` shim is never
 * returned, because spawning one puts the whole command line back through cmd.exe (8191
 * characters, plus its own quote and `%` re-parsing) — exactly the transport this launcher
 * exists to avoid. On the Windows host `codex` on PATH *is* such a shim, so the search also
 * looks for the vendored PE next to it before failing closed.
 */
export function resolveCodexBinary(
  env: Record<string, string | undefined>,
  pathEnv: string,
  isFile: (candidate: string) => boolean,
  pathApi: Pick<typeof win32Path, "join"> = win32Path,
): string {
  const override = env.CODEXIA_BIN;
  if (override) {
    if (!isFile(override)) {
      throw new LauncherError(EXIT_FAIL, `codexia: codex binary is unavailable: ${override}`);
    }
    return override;
  }

  const dirs = splitWindowsPath(pathEnv);

  for (const dir of dirs) {
    const candidate = pathApi.join(dir, "codex.exe");
    if (isFile(candidate)) return candidate;
  }

  // The npm shim is on PATH but must not be spawned; the native binary it wraps is next to it.
  for (const dir of dirs) {
    if (!NPM_SHIMS.some((shim) => isFile(pathApi.join(dir, shim)))) continue;
    for (const root of npmVendorRoots(dir, pathApi)) {
      for (const triple of VENDOR_TRIPLES) {
        const candidate = pathApi.join(root, triple, "bin", "codex.exe");
        if (isFile(candidate)) return candidate;
      }
    }
  }

  throw new LauncherError(
    EXIT_FAIL,
    "codexia: no native codex.exe on PATH (a .cmd shim is never spawned: its argv would pass " +
      "through cmd.exe). Install the codex native build or set CODEXIA_BIN to its path",
  );
}

/**
 * The `.cmd` shim checks AGENT_IDENTITY_FILE while this script reads its first argument. The loader
 * passes the same path in both, so a difference means the checked file is not the file used.
 */
export function assertIdentityPathMatchesEnv(argPath: string, envPath: string | undefined): void {
  if (envPath === undefined || envPath === "") return;
  const norm = (p: string) => win32Path.normalize(p).toLowerCase();
  if (norm(argPath) !== norm(envPath)) {
    throw new LauncherError(
      EXIT_FAIL,
      "codexia: the identity argument is not AGENT_IDENTITY_FILE; refusing to read a file that was not checked",
    );
  }
}

function isFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

if (import.meta.main) {
  try {
    const argv = Bun.argv.slice(2);
    if (argv.length === 0) {
      throw new LauncherError(EXIT_USAGE, "usage: codexia <identity-context.md> [codex arguments...]");
    }
    const [contextPath, ...hostArgs] = argv as [string, ...string[]];
    const env = process.env;
    assertIdentityPathMatchesEnv(contextPath, env.AGENT_IDENTITY_FILE);
    const profile = profileName(env.AGENT_NAME ?? "");
    assertNoProfileOverride(hostArgs);
    const binary = resolveCodexBinary(env, env.PATH ?? env.Path ?? "", isFile);
    const context = readContext(contextPath);
    validateContext(context, contextPath);
    const target = profilePath(profile, env);
    writeProfile(target, renderProfile(context));
    const codexArgs = buildCodexArgs(profile, hostArgs);
    const cmd = buildSpawnCommand(binary, codexArgs, "win32", env);
    const proc = Bun.spawn(cmd, {
      env,
      // The harness is a TUI: it keeps the terminal agent-loader handed us.
      stdio: ["inherit", "inherit", "inherit"],
    });
    process.exit(await proc.exited);
  } catch (error) {
    if (!(error instanceof LauncherError)) throw error;
    console.error(error.message);
    process.exit(error.code);
  }
}
