import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  NO_LOGIN_PLACEHOLDER,
  agentShellEnvironment,
  agentShellHome,
  isolatedShellEnvironment,
  resetShellTokenFailures,
} from "../../src/tools/agent-shell-env";
import { _resetGithubTokenCache, mintGithubShellToken } from "../../src/tools/github-app";
import { ReviewerAgent } from "../../src/agents/reviewer";
import { executeTool, redactToolOutput } from "../../src/tools/executor";
import { installToolBoundary, ToolBoundary } from "../../src/web-chat/tool-boundary";
import { defaultDenyReadRoots } from "../../src/work/sandbox";
import { animaPaths } from "../../src/core/paths";

// Everything "the operator has" lives in a fake home. No command here may reach the real login.
let home: string;
let systemConfig: string;
let realHome: string | undefined;

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "anima-shell-env-"));
  mkdirSync(join(home, ".config", "gh"), { recursive: true });
  writeFileSync(
    join(home, ".config", "gh", "hosts.yml"),
    "github.com:\n    oauth_token: OPERATOR_GH_CONFIG\n    user: operator\n",
  );
  writeFileSync(join(home, ".gitconfig"), '[credential]\n\thelper = "!f() { echo username=operator; echo password=OPERATOR_GLOBAL; }; f"\n[credential "https://github.com"]\n\thelper = "!f() { echo password=OPERATOR_URL; }; f"\n');
  writeFileSync(join(home, ".git-credentials"), ["https://operator:OPERATOR_STORE", "github.com\n"].join("@"));
  systemConfig = join(home, "system.gitconfig");
  writeFileSync(systemConfig, '[credential]\n\thelper = "!f() { echo password=OPERATOR_SYSTEM; }; f"\n');
  realHome = process.env.HOME;
  process.env.HOME = home;
});

afterAll(() => {
  if (realHome === undefined) delete process.env.HOME;
  else process.env.HOME = realHome;
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => resetShellTokenFailures());

function sh(env: NodeJS.ProcessEnv, script: string) {
  const run = Bun.spawnSync(["bash", "-c", script], {
    cwd: home,
    env: { ...env, GIT_CONFIG_SYSTEM: systemConfig },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: run.exitCode, out: run.stdout.toString() + run.stderr.toString() };
}

const fill = (host: string) => `printf 'protocol=https\\nhost=${host}\\n\\n' | git credential fill`;
const minted = async () => "ghs_" + "m".repeat(36);

describe("agent shell GitHub identity (#1353)", () => {
  test("AC-1: git never gets an operator credential for github.com", () => {
    const res = sh(isolatedShellEnvironment("finn"), fill("github.com"));
    expect(res.out).not.toContain("OPERATOR");
    expect(res.out).toContain(`password=${NO_LOGIN_PLACEHOLDER}`);
  });

  test("AC-1: another host gets no stored or system credential", () => {
    const res = sh(isolatedShellEnvironment("finn"), fill("git.example.test"));
    expect(res.out).not.toContain("OPERATOR");
    expect(res.code).not.toBe(0);
  });

  test.skipIf(!Bun.which("gh"))("AC-1: gh sees the placeholder, not the operator's config or keychain", () => {
    const res = sh(isolatedShellEnvironment("finn"), "gh auth token");
    expect(res.out.trim()).toBe(NO_LOGIN_PLACEHOLDER);
  });

  test("AC-2: the agent's own read token is what gh and git use", async () => {
    const env = await agentShellEnvironment("finn", minted);
    expect(env.GH_TOKEN).toBe(await minted());
    const res = sh(env, fill("github.com"));
    expect(res.out).toContain(`password=${await minted()}`);
    expect(res.out).not.toContain("OPERATOR");
  });

  test("AC-3: a failed mint, an agent without an App and a web-chat boundary get the placeholder", async () => {
    let calls = 0;
    const failing = async () => {
      calls += 1;
      throw new Error("no key");
    };
    expect((await agentShellEnvironment("finn", failing)).GH_TOKEN).toBe(NO_LOGIN_PLACEHOLDER);
    expect((await agentShellEnvironment("finn", failing)).GH_TOKEN).toBe(NO_LOGIN_PLACEHOLDER);
    expect(calls).toBe(1); // a failure is not retried on every command
    expect((await agentShellEnvironment("nobody-here", minted)).GH_TOKEN).toBe(NO_LOGIN_PLACEHOLDER);
    expect((await agentShellEnvironment(undefined, minted)).GH_TOKEN).toBe(NO_LOGIN_PLACEHOLDER);
    installToolBoundary(new ToolBoundary([], []));
    try {
      expect((await agentShellEnvironment("cleo", minted)).GH_TOKEN).toBe(NO_LOGIN_PLACEHOLDER);
    } finally {
      installToolBoundary(undefined);
    }
  });

  test("AC-4: GitHub SSH remotes are rewritten to HTTPS", () => {
    const env = isolatedShellEnvironment("finn");
    for (const url of ["git@github.com:o/r.git", "ssh://git@github.com/o/r.git", "ssh://git@ssh.github.com:443/o/r.git"]) {
      expect(sh(env, `git ls-remote --get-url ${url}`).out.trim()).toBe("https://github.com/o/r.git");
    }
  });

  test.skipIf(!Bun.which("ssh"))("AC-4: git over SSH is given no operator key, agent or ssh config", () => {
    const res = sh(isolatedShellEnvironment("finn"), "$GIT_SSH_COMMAND -G github.com 2>/dev/null");
    const lines = res.out.toLowerCase().split("\n");
    expect(lines.filter((line) => line.startsWith("identityfile "))).toEqual(["identityfile /dev/null"]);
    expect(lines).toContain("identitiesonly yes");
    expect(lines).toContain("identityagent none");
  });

  test("AC-4: commits and tags are not signed with the operator's key", () => {
    writeFileSync(systemConfig, '[commit]\n\tgpgsign = true\n[tag]\n\tgpgsign = true\n', { flag: "a" });
    const res = sh(isolatedShellEnvironment("finn"), "git config --get commit.gpgsign; git config --get tag.gpgsign");
    expect(res.out.trim().split("\n")).toEqual(["false", "false"]);
  });

  test("AC-5: the bash tool runs with the agent environment", async () => {
    const out = await executeTool(
      { id: "1", name: "bash", arguments: JSON.stringify({ command: 'echo "$GH_TOKEN|$GH_CONFIG_DIR"' }) },
      { agentName: "nobody-here", cwd: home, policy: null },
    );
    expect(out).toContain(`${NO_LOGIN_PLACEHOLDER}|${join(home, ".anima", "agent-gh", "nobody-here")}`);
  });

  test("AC-5: no other code path builds a shell environment without the isolation", () => {
    const hits = Bun.spawnSync(["grep", "-rl", "sandboxToolEnvironment", "src"], {
      cwd: join(import.meta.dir, "..", ".."),
      stdout: "pipe",
    }).stdout.toString().trim().split("\n").sort();
    expect(hits).toEqual(["src/tools/agent-shell-env.ts", "src/web-chat/tool-boundary.ts"]);
  });

  test("AC-5: a token printed by a command is masked in the tool result", () => {
    expect(redactToolOutput(`token is ghs_${"a".repeat(36)}`)).not.toContain("a".repeat(36));
  });

  test("ordinary source lines and git config keys stay readable in tool output", () => {
    for (const line of [
      'git config credential.https://github.com.helper "!gh auth git-credential"',
      "git config --get-all credential.https://github.com/.helper",
      'export const SOME_TOKEN = "a-fixed-public-string";',
      "const secrets = scanDecision.allowed ? checkKillByName({ tool }) : scanDecision;",
      "const secretName = someObject.someLongPropertyName;",
    ]) {
      expect(redactToolOutput(line)).toBe(line);
    }
  });

  test("real secret values are still masked in assignments", () => {
    expect(redactToolOutput('password: "hunter2hunter2hunter2"')).toBe('password: "[redacted]"');
    expect(redactToolOutput("token = abcdEFGH1234abcdEFGH1234")).toBe("token = [redacted]");
  });

  test("AC-5: an installation token with dot-separated parts is masked whole", () => {
    const parts = ["ghs_123456_eyJhbGciOiJSUzI1NiJ9abcdefgh", "eyJpc3MiOiIxMjM0NTYiLCJleHAiOjF9", "c2lnbmF0dXJlc2lnbmF0dXJlc2ln-_x"];
    const out = redactToolOutput(`token is ${parts.join(".")} end.`);
    for (const part of parts) expect(out).not.toContain(part);
    expect(out).toEndWith(" end.");
  });

  test("AC-5: the reviewer shell and the bash tool mask a token a command prints", async () => {
    const command = `printf 'ghs_%s' ${"a".repeat(36)}`;
    const reviewer = new ReviewerAgent({
      output: "ok", domain: "code", agentId: "tester", roomsDir: join(home, "rooms"), cwd: home,
      cartridgeLoader: {} as never, cartridgeRegistry: {} as never,
    });
    const access = reviewer as unknown as { toolAccess: { bash: (cmd: string) => Promise<{ stdout: string }> } };
    expect((await access.toolAccess.bash(command)).stdout).not.toContain("a".repeat(36));
    const out = await executeTool(
      { id: "2", name: "bash", arguments: JSON.stringify({ command }) },
      { agentName: "nobody-here", cwd: home, policy: null },
    );
    expect(out).not.toContain("a".repeat(36));
  });

  test("AC-6: the deny-read roots cover git's plain-text credential files", () => {
    mkdirSync(join(home, ".config", "git"), { recursive: true });
    writeFileSync(join(home, ".config", "git", "credentials"), "x\n");
    const roots = defaultDenyReadRoots(home);
    expect(roots).toContain(join(home, ".git-credentials"));
    expect(roots).toContain(join(home, ".config", "git", "credentials"));
  });
});

describe("shell token scope (#1353)", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

  test("AC-2: asks only for read, and only for permissions the installation has", async () => {
    _resetGithubTokenCache();
    let asked: unknown;
    const fetch = (async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/installation")) {
        return new Response(JSON.stringify({ id: 7, permissions: { contents: "write", pull_requests: "write", issues: "read", metadata: "read", administration: "write", workflows: "write" } }));
      }
      asked = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ token: "ghs_scoped", expires_at: new Date(Date.now() + 3_600_000).toISOString() }), { status: 201 });
    }) as unknown as typeof globalThis.fetch;
    const token = await mintGithubShellToken("finn", { fetch, readKeyPem: () => pem });
    expect(token).toBe("ghs_scoped");
    expect(asked).toEqual({ permissions: { metadata: "read", contents: "read", pull_requests: "read", issues: "read" } });
  });
});

describe("shell identity laws (gdp-wired, #1353)", () => {
  const bin = join("node_modules", ".bin", "gdp-wired");
  const root = join(import.meta.dir, "..", "..");
  const check = (file: string) => {
    const run = Bun.spawnSync([bin, "check", "--no-propose", file], {
      cwd: root,
      env: { ...process.env, HOME: realHome ?? "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: run.exitCode, out: run.stdout.toString() + run.stderr.toString() };
  };
  const installed = existsSync(join(root, bin));

  test.skipIf(!installed)("the real rules prove all six laws", () => {
    const res = check("src/tools/agent-shell-rules.ts");
    expect(res.out).toContain("6 of 6 stated laws proven");
    expect(res.code).toBe(0);
  }, 60_000);

  test.skipIf(!installed)("negative control: an operator fallback and a write scope are refused", () => {
    const res = check("test/fixtures/gdp/agent-shell-broken.ts");
    expect(res.out).toContain("broken");
    expect(res.code).toBe(1);
  }, 60_000);
});

describe("agent shells cannot fall back to the operator's login (#1356)", () => {
  test("a command that sets its own GIT_CONFIG_COUNT finds no operator credential helper", () => {
    const res = sh(isolatedShellEnvironment("finn"), `export GIT_CONFIG_COUNT=0; ${fill("github.com")}`);
    expect(res.out).not.toContain("OPERATOR");
  });

  test("a command that drops every agent git variable still never reads the operator's global or system file", () => {
    const res = sh(isolatedShellEnvironment("finn"), `unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0; ${fill("github.com")}`);
    expect(res.out).not.toContain("OPERATOR");
  });

  test("commits in an agent shell carry the agent's identity, not the operator's", () => {
    writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Operator Person\n\temail = operator@example.test\n", { flag: "a" });
    const repo = mkdtempSync(join(tmpdir(), "anima-shell-commit-"));
    try {
      const res = sh(isolatedShellEnvironment("finn"), [
        `cd ${repo}`, "git init -q", "git commit -q --allow-empty -m probe", "git log -1 --format='%an <%ae>|%cn <%ce>'",
      ].join(" && "));
      expect(res.code).toBe(0);
      expect(res.out).not.toContain("operator");
      expect(res.out).not.toContain("Operator");
      expect(res.out).toContain("finn");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("the read tool refuses git's plain-text store, gh's stored login and the global git config", async () => {
    for (const path of [join(home, ".git-credentials"), join(home, ".config", "gh", "hosts.yml"), join(home, ".gitconfig")]) {
      const out = await executeTool(
        { id: "r", name: "read", arguments: JSON.stringify({ path }) },
        { agentName: "finn", cwd: home, policy: null },
      );
      expect(out).not.toContain("OPERATOR");
      expect(out).toContain("operator credential file");
    }
  });

  test("a search tool that would walk into a credential directory is refused", async () => {
    const out = await executeTool(
      { id: "g", name: "grep", arguments: JSON.stringify({ pattern: "oauth_token", path: join(home, ".config") }) },
      { agentName: "finn", cwd: home, policy: null },
    );
    expect(out).not.toContain("OPERATOR");
    expect(out).toContain("operator credential file");
  });
});

describe("agent shells run with a HOME of their own (#1356)", () => {
  test("HOME is the agent's own directory, created, and rooms and substrate still resolve to the operator's", async () => {
    const env = await agentShellEnvironment("finn", async () => { throw new Error("no key"); });
    expect(env.HOME).toBe(join(home, ".anima", "agent-home", "finn"));
    expect(env.HOME).toBe(agentShellHome("finn"));
    expect(existsSync(env.HOME!)).toBe(true);
    // The operator's resolved directories, whatever ANIMA_ROOMS_DIR or ANIMA_SUBSTRATE_DIR the server runs with.
    expect(env.ANIMA_ROOMS_DIR).toBe(animaPaths().roomsDir);
    expect(env.ANIMA_SUBSTRATE_DIR).toBe(animaPaths().defaultSubstrateDir);
    expect(env.ANIMA_ROOMS_DIR!.startsWith(env.HOME!)).toBe(false);
  });

  test.skipIf(!Bun.which("gh"))("a command that drops GH_TOKEN and GH_CONFIG_DIR finds no operator gh login", async () => {
    const env = await agentShellEnvironment("finn", async () => { throw new Error("no key"); });
    const res = sh(env, "env -u GH_TOKEN -u GH_CONFIG_DIR gh auth token");
    expect(res.out).not.toContain("OPERATOR");
    expect(res.code).not.toBe(0);
  });

  test("a command that drops every git variable finds no credential file or config of the operator's under ~", async () => {
    const env = await agentShellEnvironment("finn", async () => { throw new Error("no key"); });
    const res = sh(env, [
      "unset GIT_CONFIG_GLOBAL GIT_CONFIG_NOSYSTEM GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0 GH_TOKEN GH_CONFIG_DIR",
      "cat ~/.git-credentials ~/.config/gh/hosts.yml ~/.gitconfig 2>/dev/null",
      fill("github.com"),
    ].join("; "));
    expect(res.out).not.toContain("OPERATOR");
  });

  test("the bash tool runs with the agent's HOME", async () => {
    const out = await executeTool(
      { id: "h", name: "bash", arguments: JSON.stringify({ command: 'echo "home=$HOME"' }) },
      { agentName: "finn", cwd: home, policy: null },
    );
    expect(out).toContain(`home=${join(home, ".anima", "agent-home", "finn")}`);
  });

  test("room extraActions keep the operator's HOME", () => {
    expect(isolatedShellEnvironment("finn").HOME).toBe(home);
  });
});

describe("agent names and unnamed shells (#1508)", () => {
  test("names that differ only in case share one home and one gh directory", async () => {
    expect(agentShellHome("Finn")).toBe(agentShellHome("finn"));
    expect(isolatedShellEnvironment("Finn").GH_CONFIG_DIR).toBe(isolatedShellEnvironment("finn").GH_CONFIG_DIR);
  });

  test("an unnamed shell shares the unknown home", () => {
    expect(agentShellHome(undefined).endsWith("unknown")).toBe(true);
  });
});

describe("agent shells use their own SSH directory, not the operator's (#1508 follow-up)", () => {
  const noKey = async () => { throw new Error("no key"); };
  let fakeBin: string;
  let realPath: string | undefined;

  beforeAll(() => {
    // Stand-ins for the real programs: each prints its own path and the arguments it was given.
    fakeBin = mkdtempSync(join(tmpdir(), "anima-fake-ssh-"));
    for (const program of ["ssh", "scp", "sftp"]) {
      writeFileSync(join(fakeBin, program), `#!/bin/sh\necho "ran=$0"\nfor a in "$@"; do echo "arg=$a"; done\n`, { mode: 0o755 });
    }
  });

  afterAll(() => rmSync(fakeBin, { recursive: true, force: true }));

  function withFakePrograms<T>(body: () => Promise<T>): Promise<T> {
    realPath = process.env.PATH;
    process.env.PATH = `${fakeBin}:${realPath ?? ""}`;
    return body().finally(() => {
      process.env.PATH = realPath;
    });
  }

  test("ssh, scp and sftp run the real program with no operator config, agent socket, shared connection or default key", async () => {
    await withFakePrograms(async () => {
      const env = await agentShellEnvironment("finn", noKey);
      const agentHome = agentShellHome("finn");
      expect(env.PATH!.split(":")[0]).toBe(join(agentHome, "bin"));
      for (const program of ["ssh", "scp", "sftp"]) {
        const res = sh(env, `${program} -o IdentityAgent=/tmp/operator-agent target.example.test`);
        expect(res.code).toBe(0);
        expect(res.out).toContain(`ran=${join(fakeBin, program)}`);
        const args = res.out.split("\n").filter((line) => line.startsWith("arg=")).map((line) => line.slice(4));
        expect(args.slice(0, 2)).toEqual(["-F", "/dev/null"]);
        for (const option of ["IdentitiesOnly=yes", "IdentityAgent=none", "ControlPath=none", "IdentityFile=/dev/null",
          `UserKnownHostsFile=${join(agentHome, ".ssh", "known_hosts")}`]) {
          expect(args).toContain(option);
        }
        // The wrapper's options come first, so the command's own -o cannot bring back an agent socket.
        expect(args.indexOf("IdentityAgent=none")).toBeLessThan(args.indexOf("IdentityAgent=/tmp/operator-agent"));
        expect(args.at(-1)).toBe("target.example.test");
      }
    });
  });

  test("the agent's own config and key are used when it has them", async () => {
    await withFakePrograms(async () => {
      const sshDir = join(agentShellHome("rowan"), ".ssh");
      mkdirSync(sshDir, { recursive: true });
      writeFileSync(join(sshDir, "config"), "Host myvps\n  HostName 203.0.113.5\n");
      writeFileSync(join(sshDir, "id_ed25519"), "agent key\n", { mode: 0o600 });
      const env = await agentShellEnvironment("rowan", noKey);
      const res = sh(env, "ssh myvps");
      expect(res.out).toContain(`arg=${join(sshDir, "config")}`);
      expect(res.out).toContain(`arg=IdentityFile=${join(sshDir, "id_ed25519")}`);
    });
  });

  test("building the environment again keeps one wrapper folder on PATH", async () => {
    await withFakePrograms(async () => {
      await agentShellEnvironment("finn", noKey);
      const env = await agentShellEnvironment("finn", noKey);
      const bin = join(agentShellHome("finn"), "bin");
      expect(env.PATH!.split(":").filter((entry) => entry === bin)).toHaveLength(1);
    });
  });

  test.skipIf(!Bun.which("ssh"))("the real ssh resolves no default key, agent socket or known_hosts of the account", async () => {
    const env = await agentShellEnvironment("finn", noKey);
    const agentHome = agentShellHome("finn");
    const res = sh(env, "ssh -o IdentityAgent=/tmp/operator-agent -G target.example.test");
    expect(res.code).toBe(0);
    const lines = res.out.split("\n");
    expect(lines).toContain("identitiesonly yes");
    expect(lines).toContain("identityagent none");
    const identities = lines.filter((line) => line.startsWith("identityfile ")).map((line) => line.slice(13));
    expect(identities.length).toBeGreaterThan(0);
    for (const identity of identities) expect(identity === "/dev/null" || identity.startsWith(agentHome)).toBe(true);
    expect(lines).toContain(`userknownhostsfile ${join(agentHome, ".ssh", "known_hosts")}`);
  });

  test("room extraActions keep the operator's PATH and ssh", () => {
    expect(isolatedShellEnvironment("finn").PATH).toBe(process.env.PATH);
  });
});
