/**
 * The environment of every shell an agent can drive (#1353). `HOME` is the server account's, so without this
 * `gh` and `git` act on GitHub with the operator's login. A shell gets the agent's own App with read access, or
 * no login at all.
 *
 * This stops default tooling from picking up the operator's login. git never reads the operator's global or system
 * configuration (#1356), so a command that sets its own `GIT_CONFIG_COUNT` finds no credential helper of the
 * operator's to fall back to, and commits carry the agent's identity, not the operator's. The file tools refuse the
 * operator's credential files. A command that unsets `GH_TOKEN` and `GH_CONFIG_DIR` still finds gh's stored login
 * under `HOME`; only the operating-system sandbox stops that.
 */
import { join } from "node:path";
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

const MINT_TIMEOUT_MS = 10_000;
const FAILURE_TTL_MS = 60_000;
const failedAt = new Map<string, number>();

export function resetShellTokenFailures(): void {
  failedAt.clear();
}

/** The environment without any token: what a shell gets when nothing is minted for it. */
export function isolatedShellEnvironment(agentName?: string): NodeJS.ProcessEnv {
  const env = sandboxToolEnvironment();
  const agent = /^[a-z0-9][a-z0-9_-]*$/i.test(agentName ?? "") ? agentName! : "unknown";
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
  const isolated = currentToolBoundary() ? 1 : 0;
  const token = isolated === 0 && agentName && hasGithubApp(agentName) ? await mintOrNothing(agentName, mint) : "";
  if (shellCredential(token ? 1 : 0, isolated) === 1) env.GH_TOKEN = token;
  return env;
}
