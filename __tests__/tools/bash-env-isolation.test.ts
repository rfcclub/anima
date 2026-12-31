import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentLoader } from "../../src/agents/loader";
import { ReviewerAgent } from "../../src/agents/reviewer";
import { CartridgeLoader } from "../../src/cartridge/loader";
import { CartridgeRegistry } from "../../src/cartridge/registry";
import { executeTool, redactToolOutput } from "../../src/tools/executor";
import { installToolBoundary, sandboxToolEnvironment } from "../../src/web-chat/tool-boundary";
import { redactSecrets } from "../../src/work/publish-secrets";

const ALLOW_LISTED_ENV = new Set(["PATH", "HOME", "TMPDIR", "LANG", "TZ"]);
const SHELL_ADDED_ENV = new Set(["PWD", "SHLVL", "_", "OLDPWD"]);
// Set by the agent shells themselves so gh and git never pick up the operator's login (rfcclub/anima#1353).
const IDENTITY_ENV = /^(GH_CONFIG_DIR|GH_TOKEN|GIT_TERMINAL_PROMPT|GIT_SSH_COMMAND|GIT_CONFIG_COUNT|GIT_CONFIG_(KEY|VALUE)_\d+|GIT_CONFIG_GLOBAL|GIT_CONFIG_NOSYSTEM|GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL)|ANIMA_ROOMS_DIR|ANIMA_SUBSTRATE_DIR)$/;

const SECRET_ENV_VARS = {
  ANIMA_TELEGRAM_BOT_TOKEN: "tg-bot-secret-value-for-env-test-123456",
  OPENAI_API_KEY: "sk-proj1234567890abcdefghijklmnop",
  CUSTOM_SECRET_VAR: "custom-secret-value-not-allowed-987654",
} as const;

const GIT_SHA_40 = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4";

function parseEnvLines(output: string): Map<string, string> {
  const vars = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq > 0) vars.set(line.slice(0, eq), line.slice(eq + 1));
  }
  return vars;
}

describe("bash environment isolation outside web chat (rfcclub/anima#749)", () => {
  let savedEnv: Record<string, string | undefined>;
  let savedTz: string | undefined;
  let tempDir: string;

  beforeEach(() => {
    installToolBoundary(undefined);
    savedEnv = {};
    for (const [key, value] of Object.entries(SECRET_ENV_VARS)) {
      savedEnv[key] = process.env[key];
      process.env[key] = value;
    }
    savedTz = process.env.TZ;
    tempDir = mkdtempSync(join(tmpdir(), "anima-749-"));
  });

  afterEach(() => {
    installToolBoundary(undefined);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("sandboxToolEnvironment returns only defined allow-listed keys without a tool boundary", () => {
    delete process.env.TZ;
    const env = sandboxToolEnvironment();
    expect(env).toBeDefined();
    expect("TZ" in env).toBe(false);
    for (const key of Object.keys(env)) {
      expect(ALLOW_LISTED_ENV.has(key)).toBe(true);
    }
    for (const secretKey of Object.keys(SECRET_ENV_VARS)) {
      expect(secretKey in env).toBe(false);
    }
  });

  test("executeTool bash outside web chat only receives allow-listed env vars", async () => {
    const output = await executeTool(
      { id: "c1", name: "bash", arguments: JSON.stringify({ command: "printenv" }) },
      { cwd: tempDir, policy: null },
    );

    for (const [key, value] of Object.entries(SECRET_ENV_VARS)) {
      expect(output).not.toContain(key);
      expect(output).not.toContain(value);
    }

    const vars = parseEnvLines(output);
    expect(vars.has("PATH")).toBe(true);
    for (const key of vars.keys()) {
      expect(ALLOW_LISTED_ENV.has(key) || SHELL_ADDED_ENV.has(key) || IDENTITY_ENV.test(key)).toBe(true);
    }
  });

  test("ReviewerAgent default bash does not inherit secret env vars outside web chat", async () => {
    const reviewer = new ReviewerAgent({
      output: "ok",
      domain: "code",
      agentId: "tester",
      roomsDir: join(tempDir, "rooms"),
      cwd: tempDir,
      cartridgeLoader: {} as CartridgeLoader,
      cartridgeRegistry: {} as CartridgeRegistry,
    });

    const result = await (reviewer as unknown as {
      toolAccess: { bash: (cmd: string) => Promise<{ stdout: string }> };
    }).toolAccess.bash("printenv");
    const envDump = result.stdout;
    for (const [key, value] of Object.entries(SECRET_ENV_VARS)) {
      expect(envDump).not.toContain(key);
      expect(envDump).not.toContain(value);
    }
    const vars = parseEnvLines(envDump);
    expect(vars.has("PATH")).toBe(true);
    for (const key of vars.keys()) {
      expect(ALLOW_LISTED_ENV.has(key) || SHELL_ADDED_ENV.has(key) || IDENTITY_ENV.test(key)).toBe(true);
    }
  });

  test("AgentLoader extraActions omit secret env vars while keeping ANIMA_ROOM_DIR", async () => {
    const roomsDir = join(tempDir, "rooms");
    const roomDir = join(roomsDir, "tester");
    mkdirSync(roomDir, { recursive: true });
    writeFileSync(join(roomDir, "GENE.md"), "# gene\n");
    writeFileSync(join(roomDir, "CTX.md"), "# ctx\n");
    writeFileSync(
      join(roomDir, "config.yaml"),
      JSON.stringify({
        identity: { name: "tester", label: "Tester" },
        provider: { type: "fixture", model: "fixture-model" },
        policy: { allowedRoots: [roomDir], allowedTools: ["bash"] },
        session: { defaultMode: "auto", autoModeOptIn: false },
        boot: {
          gene: "GENE.md",
          sessionContext: ["CTX.md"],
          extraActions: [{ label: "dump-env", run: "printenv" }],
        },
        memory: { type: "null" },
      }),
    );

    const loader = new AgentLoader({ roomsDir, log() {} });
    const loaded = await loader.load("tester");
    const envDump = loaded.extraActionResults?.[0]?.stdout ?? "";

    for (const [key, value] of Object.entries(SECRET_ENV_VARS)) {
      expect(envDump).not.toContain(key);
      expect(envDump).not.toContain(value);
    }
    const vars = parseEnvLines(envDump);
    expect(vars.get("ANIMA_ROOM_DIR")).toBe(roomDir);
    for (const key of vars.keys()) {
      expect(
        ALLOW_LISTED_ENV.has(key) || SHELL_ADDED_ENV.has(key) || IDENTITY_ENV.test(key) || key === "ANIMA_ROOM_DIR",
      ).toBe(true);
    }
  });
});

describe("tool output secret redaction (rfcclub/anima#749)", () => {
  let tempDir: string;

  beforeEach(() => {
    installToolBoundary(undefined);
    tempDir = mkdtempSync(join(tmpdir(), "anima-749-redact-"));
  });

  afterEach(() => {
    installToolBoundary(undefined);
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("executeTool bash redacts secret-shaped values while preserving 40-char git hex SHAs", async () => {
    const skKey = ["sk", "AbCdEfGhIjKlMnOpQrStUvWx"].join("-");
    const ghToken = ["ghp", "1234567890abcdefghijklmnop"].join("_");
    const bearerTok = "eyJhbGciOiJIUzI1NiJ9.payloadtoken123.sig";
    const assignedSecret = "superSecretValue12345";
    const urlCreds = "https://alice:hunter2secret@example.com/repo.git";
    const hexAssigned = GIT_SHA_40;
    const sampleFile = join(tempDir, "sample.txt");

    writeFileSync(
      sampleFile,
      [
        `commit ${GIT_SHA_40}`,
        `openai=${skKey}`,
        `github=${ghToken}`,
        `SECRET_VALUE=${assignedSecret}`,
        `TOKEN=${hexAssigned}`,
        `Authorization: Bearer ${bearerTok}`,
        `remote=${urlCreds}`,
      ].join("\n"),
    );

    const output = await executeTool(
      { id: "c2", name: "bash", arguments: JSON.stringify({ command: `cat ${sampleFile}` }) },
      { cwd: tempDir, policy: null },
    );

    expect(output).toContain(`commit ${GIT_SHA_40}`);
    expect(output).not.toContain(skKey);
    expect(output).not.toContain(ghToken);
    expect(output).not.toContain(assignedSecret);
    expect(output).not.toContain(bearerTok);
    expect(output).not.toContain("hunter2secret");
    expect(output).not.toContain(`TOKEN=${hexAssigned}`);
    expect(output).toContain("Authorization: Bearer [redacted]");
    expect(output).toContain("https://[redacted]@example.com/repo.git");
    expect(output).toContain("[redacted]");
  });

  test("executeTool read redacts PEM private keys and preserves 40-char git hex SHAs", async () => {
    const pemHeader = ["-----BEGIN ", "RSA PRIVATE KEY-----"].join("");
    const pemFooter = ["-----END ", "RSA PRIVATE KEY-----"].join("");
    const pemBody = "MIIEowIBAAKCAQEAtestbodylineforredaction0123456789";
    const pemFile = join(tempDir, "key.txt");
    writeFileSync(pemFile, `commit ${GIT_SHA_40}\n${pemHeader}\n${pemBody}\n${pemFooter}\n`);

    const output = await executeTool(
      { id: "c3", name: "read", arguments: JSON.stringify({ path: pemFile }) },
      { cwd: tempDir, policy: null },
    );

    expect(output).toContain(GIT_SHA_40);
    expect(output).not.toContain(pemBody);
    expect(output).not.toContain(pemHeader);
    expect(output).toContain("[redacted]");
  });

  test("executeTool redacts secrets from error messages and invalid tool arguments", async () => {
    const skKey = ["sk", "ErrorPathSecretKey1234567890"].join("-");

    const missingOutput = await executeTool(
      { id: "c4", name: "read", arguments: JSON.stringify({ path: join(tempDir, `missing-${skKey}.txt`) }) },
      { cwd: tempDir, policy: null },
    );
    expect(missingOutput).not.toContain(skKey);
    expect(missingOutput).toContain("[redacted]");

    const badArgsOutput = await executeTool(
      { id: "c5", name: "bash", arguments: `{bad ${skKey}` },
      { cwd: tempDir, policy: null },
    );
    expect(badArgsOutput).not.toContain(skKey);
    expect(badArgsOutput).toContain("[redacted]");
  });

  test("redactSecrets keeps strict bare hex redaction by default for publish-guard", () => {
    expect(redactSecrets(`commit ${GIT_SHA_40}`)).toBe("commit [redacted]");
    expect(redactSecrets(`commit ${GIT_SHA_40}`, { allowHexIds: true })).toBe(`commit ${GIT_SHA_40}`);
    expect(redactSecrets(`TOKEN=${GIT_SHA_40}`, { allowHexIds: true })).toBe("[redacted]");
    expect(redactToolOutput("Authorization: Bearer abcdef123456")).toBe("Authorization: Bearer [redacted]");
  });

  test("executeTool preserves macOS temp paths while redacting secrets and preserving git SHAs", async () => {
    const macTempPath = "/var/folders/xx/_15f_6pn4dgb5l2tr2wll6fh0000gn/T/out.txt";
    const mkdtempPath = "/var/folders/xx/_15f_6pn4dgb5l2tr2wll6fh0000gn/T/anima-loop-characterization-AbCdEf/room/missing.txt";
    const ciTempPath = "/home/runner/work/_temp/anima-ci.a1b2c3d4/tmp/anima-loop-characterization-AbCdEf/room/missing.txt";
    const skKey = ["sk", "PathPreserveSecretKey1234567890"].join("-");
    const sampleFile = join(tempDir, "paths.txt");
    writeFileSync(
      sampleFile,
      [
        `Written 2 chars to ${macTempPath}`,
        `open '${mkdtempPath}'`,
        `open '${ciTempPath}'`,
        `commit ${GIT_SHA_40}`,
        `key=${skKey}`,
      ].join("\n"),
    );

    const output = await executeTool(
      { id: "c6", name: "read", arguments: JSON.stringify({ path: sampleFile }) },
      { cwd: tempDir, policy: null },
    );

    expect(output).toContain(`Written 2 chars to ${macTempPath}`);
    expect(output).toContain(`open '${mkdtempPath}'`);
    expect(output).toContain(`open '${ciTempPath}'`);
    expect(output).toContain(`commit ${GIT_SHA_40}`);
    expect(output).not.toContain(skKey);
    expect(output).toContain("[redacted]");
  });
});
