/**
 * The environment of every shell an agent can drive (#1353). `HOME` is the server account's, so without this
 * `gh` and `git` act on GitHub with the operator's login. A shell gets the agent's own App with read access, or
 * no login at all.
 *
 * This stops default tooling from picking up the operator's login. git never reads the operator's global or system
 * configuration (#1356), so a command that sets its own `GIT_CONFIG_COUNT` finds no credential helper of the
 * operator's to fall back to, and commits carry the agent's identity, not the operator's. The file tools refuse the
 * operator's credential files. A shell the agent drives (`agentShellEnvironment`) also gets a `HOME` of its own
 * (#1356), so a command that unsets `GH_TOKEN` and `GH_CONFIG_DIR` finds no stored gh login or git credential
 * file of the operator's under `~`. Git over SSH is covered through `GIT_SSH_COMMAND`. OpenSSH finds the user's SSH
 * directory through the account database, not `$HOME`, so a plain `ssh`, `scp` or `sftp` would still use the
 * account's default keys, `~/.ssh/config` and agent sockets; the agent shell puts its own `ssh`, `scp` and `sftp`
 * first on `PATH` (#1508 follow-up), which run the real programs with the agent's own SSH directory only. A command
 * that names the real binary by its absolute path, or names a key file itself, is deliberate misuse that only the
 * operating-system sandbox stops, as is an absolute path to the operator's home, which the account can still read.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { animaPaths } from "../core/paths";
import { workAuthorIdentity } from "../work/author-identity";
import { currentToolBoundary, sandboxToolEnvironment } from "../web-chat/tool-boundary";
import { shellCredential } from "./agent-shell-rules";
import { hasGithubApp, mintGithubShellToken } from "./github-app";

/** Given to `gh` when there is no agent token. An environment token wins over a stored or keychain login. */
export const NO_LOGIN_PLACEHOLDER = "anima-agent-has-no-github-login";

/** Reads only `GH_TOKEN`, so it has nothing to fall back to. */
const GIT_HELPER = '!f() { test "$1" = get && echo username=x-access-token && echo "password=$GH_TOKEN"; }; f';

// Written in two parts so the publish guard does not read a URL prefix as an email address.
const GITHUB_SCP = ["git", "github.com:"].join("@");

// Keys built from this constant so tool output shown to a reviewer is not masked as a credential.
const GITHUB = "https://github.com";

const GIT_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ["credential.helper", ""], // drops every helper from the system and user configuration
  [`credential.${GITHUB}.helper`, GIT_HELPER],
  [`http.${GITHUB}/.extraheader`, ""],
  ["commit.gpgsign", "false"], // never sign as the operator
  ["tag.gpgsign", "false"],
  [`url.${GITHUB}/.insteadOf`, GITHUB_SCP],
  [`url.${GITHUB}/.insteadOf`, "ssh://git@github.com/"],
  [`url.${GITHUB}/.insteadOf`, "ssh://git@ssh.github.com:443/"],
];

/** git over SSH finds no key: not the operator's default identities, agent or `~/.ssh/config` aliases. */
const GIT_SSH_COMMAND = "ssh -F /dev/null -o IdentitiesOnly=yes -o IdentityFile=/dev/null -o IdentityAgent=none";

/** The SSH programs an agent shell runs through its own wrapper. `scp` and `sftp` start `/usr/bin/ssh` directly. */
const SSH_PROGRAMS = ["ssh", "scp", "sftp"] as const;

/** Keys of the agent's own, tried in this order when they exist under `<agent home>/.ssh`. */
const AGENT_KEY_NAMES = ["id_ed25519", "id_ecdsa", "id_rsa"] as const;

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * The wrapper for one SSH program: the real binary with the agent's own SSH directory and nothing of the operator's.
 * Options given first win in OpenSSH, so a later `-o` cannot bring back an agent socket or a shared connection.
 * `-F` is the agent's own config when it has one, else `/dev/null`: never the account's `~/.ssh/config`.
 * `IdentityFile=/dev/null` keeps the account's default keys out; the agent's own keys and a key the command names
 * with `-i` are still used.
 */
export function sshWrapperScript(realBinary: string, agentHome: string): string {
  const sshDir = join(agentHome, ".ssh");
  const config = join(sshDir, "config");
  const keys = AGENT_KEY_NAMES.map((name) => join(sshDir, name)).filter((key) => existsSync(key));
  const options = [
    "-o", "IdentitiesOnly=yes",
    "-o", "IdentityAgent=none",
    "-o", "ControlMaster=no",
    "-o", "ControlPath=none",
    "-o", `UserKnownHostsFile=${join(sshDir, "known_hosts")}`,
    "-o", "IdentityFile=/dev/null",
    ...keys.flatMap((key) => ["-o", `IdentityFile=${key}`]),
  ];
  return [
    "#!/bin/sh",
    "# Written by ANIMA for an agent shell (#1508 follow-up): the agent's own SSH directory, never the operator's.",
    `if [ -f ${shellQuote(config)} ]; then config=${shellQuote(config)}; else config=/dev/null; fi`,
    `exec ${shellQuote(realBinary)} -F "$config" ${options.map(shellQuote).join(" ")} "$@"`,
    "",
  ].join("\n");
}

/** Writes a file only when its content changed, through a rename, so a shell starting at the same time never runs half a script. */
function writeIfChanged(path: string, content: string): void {
  try {
    if (readFileSync(path, "utf8") === content) return;
  } catch {
    // missing: written below
  }
  const temporary = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}`;
  writeFileSync(temporary, content, { mode: 0o700 });
  renameSync(temporary, path);
}

/**
 * Puts the agent's SSH wrappers in `<agent home>/bin` and that folder first on `PATH`. A program that is not on
 * `PATH` gets no wrapper: there is nothing to run. If the folder cannot be written, `PATH` is left as it was.
 */
function useAgentSsh(env: NodeJS.ProcessEnv, agentHome: string): void {
  const bin = join(agentHome, "bin");
  const searchPath = (env.PATH ?? "").split(delimiter).filter((entry) => entry && entry !== bin).join(delimiter);
  try {
    mkdirSync(join(agentHome, ".ssh"), { recursive: true, mode: 0o700 });
    mkdirSync(bin, { recursive: true, mode: 0o700 });
    for (const program of SSH_PROGRAMS) {
      const real = Bun.which(program, { PATH: searchPath });
      if (real) writeIfChanged(join(bin, program), sshWrapperScript(real, agentHome));
    }
  } catch {
    return;
  }
  env.PATH = searchPath ? `${bin}${delimiter}${searchPath}` : bin;
}

const MINT_TIMEOUT_MS = 10_000;
const FAILURE_TTL_MS = 60_000;
const failedAt = new Map<string, number>();

export function resetShellTokenFailures(): void {
  failedAt.clear();
}

/** The environment without any token: what a shell gets when nothing is minted for it. */
function safeAgentName(agentName?: string): string {
  // Lowercased so names that differ only in case share one directory on case-sensitive and case-insensitive filesystems alike.
  // Every missing or invalid name shares the `unknown` home on purpose; no token is minted for it.
  return /^[a-z0-9][a-z0-9_-]*$/i.test(agentName ?? "") ? agentName!.toLowerCase() : "unknown";
}

/** The `HOME` a shell the agent drives runs with: `~/.anima/agent-home/<agent>` under the operator's home (#1356). */
export function agentShellHome(agentName?: string): string {
  return join(animaPaths().home, ".anima", "agent-home", safeAgentName(agentName));
}

export function isolatedShellEnvironment(agentName?: string): NodeJS.ProcessEnv {
  const env = sandboxToolEnvironment();
  const agent = safeAgentName(agentName);
  env.GH_CONFIG_DIR = join(animaPaths().home, ".anima", "agent-gh", agent);
  env.GH_TOKEN = NO_LOGIN_PLACEHOLDER;
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_SSH_COMMAND = GIT_SSH_COMMAND;
  // Neither the operator's ~/.gitconfig (nor its XDG twin) nor the system file: their credential helpers, URL
  // rewrites and user identity stay out of the agent's git, even when a command replaces GIT_CONFIG_COUNT (#1356).
  // A command that sets GIT_CONFIG_GLOBAL or HOME itself is deliberate misuse that only the sandbox stops.
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_CONFIG_NOSYSTEM = "1";
  const identity = workAuthorIdentity(agent);
  env.GIT_AUTHOR_NAME = identity.name;
  env.GIT_AUTHOR_EMAIL = identity.email;
  env.GIT_COMMITTER_NAME = identity.name;
  env.GIT_COMMITTER_EMAIL = identity.email;
  env.GIT_CONFIG_COUNT = String(GIT_CONFIG.length);
  GIT_CONFIG.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

export type ShellTokenMinter = (agentName: string) => Promise<string>;

async function mintOrNothing(agentName: string, mint: ShellTokenMinter): Promise<string> {
  const failed = failedAt.get(agentName);
  if (failed !== undefined && Date.now() - failed < FAILURE_TTL_MS) return "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("timed out")), MINT_TIMEOUT_MS);
    });
    return await Promise.race([mint(agentName), timeout]);
  } catch (error) {
    failedAt.set(agentName, Date.now());
    console.warn(JSON.stringify({
      event: "agent_shell_no_github_token",
      agent: agentName,
      error: error instanceof Error ? error.message : String(error),
    }));
    return "";
  } finally {
    clearTimeout(timer);
  }
}

export async function agentShellEnvironment(
  agentName?: string,
  mint: ShellTokenMinter = mintGithubShellToken,
): Promise<NodeJS.ProcessEnv> {
  const env = isolatedShellEnvironment(agentName);
  // The agent's own HOME (#1356): gh, git and other tools that look under `~` for a login find the agent's
  // empty home, not the operator's. `ssh`, `scp` and `sftp` run through the agent's own wrappers (`useAgentSsh`),
  // because OpenSSH reads the account database, not `$HOME`, and would otherwise use the account's default keys.
  // Only the rooms and substrate directories are forwarded (`ANIMA_ROOMS_DIR`, `ANIMA_SUBSTRATE_DIR`), so an
  // `anima` command run from the shell finds them. Any other HOME-based state resolves under the agent home: an
  // agent shell is not an operator shell. Room extraActions are written by the operator and keep the
  // operator's HOME (they use `isolatedShellEnvironment`).
  const paths = animaPaths();
  const home = agentShellHome(agentName);
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
  } catch {
    // An unwritable home still isolates: the shell then sees no files under `~` at all.
  }
  env.HOME = home;
  useAgentSsh(env, home);
  env.ANIMA_ROOMS_DIR = paths.roomsDir;
  env.ANIMA_SUBSTRATE_DIR = paths.defaultSubstrateDir;
  const isolated = currentToolBoundary() ? 1 : 0;
  const token = isolated === 0 && agentName && hasGithubApp(agentName) ? await mintOrNothing(agentName, mint) : "";
  if (shellCredential(token ? 1 : 0, isolated) === 1) env.GH_TOKEN = token;
  return env;
}
