import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { defaultLaunchDir, resolveLauncher } from "./agent-loader.ts";
import { type FakeRuntime, startFakeRuntime } from "./test-support/fake-runtime.ts";

const INSTALL = join(import.meta.dir, "install-agent-loader.sh");
const LOADER_TS = join(import.meta.dir, "agent-loader.ts");
const KIROIA = join(import.meta.dir, "launchers", "kiro", "kiroia");
const IS_WINDOWS = process.platform === "win32";

if (IS_WINDOWS) {
  console.warn(
    "POSIX-only kiro reachability suite: skipping the 4 install-agent-loader.sh and symlink cases on Windows.",
  );
}

const tempDirs: string[] = [];
const runtimes: FakeRuntime[] = [];
afterEach(() => {
  while (runtimes.length) runtimes.pop()!.stop();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "kiro-reach-"));
  tempDirs.push(dir);
  return dir;
}

async function install(dir: string): Promise<number> {
  const proc = Bun.spawn(["sh", INSTALL], { env: { ...process.env, AGENT_LOADER_INSTALL_DIR: dir }, stdout: "pipe", stderr: "pipe" });
  return await proc.exited;
}

/** Records argv NUL-separated, the way verify-launchers does, so the assertions read the real spawn. */
const STUB_SCRIPT = `#!/bin/sh
for a in "$@"; do printf '%s\\0' "$a"; done > "\${STUB_OUT:?}"
exit 0
`;

// AC-1 only holds on the main host if the loader can reach a real launcher. The launchers shipped
// in this repository are not under the default launch directory, so without the install step
// `agent-loader <agent> kiro` fails with "launcher not executable" before Kiro ever starts.
describe("kiro launcher reachability (AC-1)", () => {
  test("WHEN the install step has NOT run THEN the loader fails closed instead of starting a session without the identity", () => {
    const dir = temp();

    expect(() => resolveLauncher({ harness: "kiro", launchDir: dir, platform: "linux" })).toThrow(/launcher not executable: .*kiroia/);
  });

  describe.skipIf(IS_WINDOWS)("install-agent-loader.sh (POSIX)", () => {
    test("WHEN the install step has run THEN resolveLauncher finds an executable kiro launcher", async () => {
      const dir = temp();
      expect(await install(dir)).toBe(0);

      const resolved = resolveLauncher({ harness: "kiro", launchDir: dir, platform: "linux" });

      expect(resolved).toBe(join(dir, "kiro", "kiroia"));
      expect(statSync(resolved).mode & 0o111).not.toBe(0);
    });

    test("WHEN the install step has run THEN the link is the kiroia this tree maintains, not a copy", async () => {
      const dir = temp();
      expect(await install(dir)).toBe(0);

      // A symlink, not a copy, and it must keep the kiro/<launcher> shape: kiroia resolves its own
      // kiroia.ts relative to its real location (`$here/../../kiroia.ts`).
      expect(readlinkSync(join(dir, "kiro", "kiroia"))).toBe(KIROIA);
      expect(existsSync(join(dirname(realpathSync(KIROIA)), "..", "..", "kiroia.ts"))).toBe(true);
    });

    test("the default launch directory on the main host is the one the install step writes into", async () => {
      const home = temp();
      const launchDir = defaultLaunchDir("linux", home, "/repo", {});

      // Not written yet: this is the state the main host was in before the install step existed.
      expect(launchDir).toBe(join(home, "scripts"));
      expect(() => resolveLauncher({ harness: "kiro", launchDir, platform: "linux" })).toThrow(/kiroia/);

      // After the install step the same default directory resolves.
      expect(await install(launchDir)).toBe(0);
      expect(resolveLauncher({ harness: "kiro", launchDir, platform: "linux" })).toBe(join(launchDir, "kiro", "kiroia"));
    });

    test("WHEN the install step has run THEN `agent-loader launch <agent> kiro` starts Kiro with the identity", async () => {
      const home = temp();
      const launchDir = join(home, "scripts");
      const binDir = join(home, "bin");
      const agentsDir = join(home, "kiro-agents");
      const out = join(home, "argv.out");
      mkdirSync(dirname(join(home, ".anima", "data", "colony.json")), { recursive: true });
      writeFileSync(join(home, ".anima", "data", "colony.json"), JSON.stringify({ agents: [{ name: "lena" }] }));
      mkdirSync(binDir, { recursive: true });
      // kiroia is `exec bun kiroia.ts`, so bun has to stay on PATH for the child, and kiro-cli is stubbed.
      writeFileSync(join(binDir, "kiro-cli"), STUB_SCRIPT);
      chmodSync(join(binDir, "kiro-cli"), 0o755);

      expect(await install(launchDir)).toBe(0);
      const fake = startFakeRuntime();
      runtimes.push(fake);

      const proc = Bun.spawn([process.execPath, LOADER_TS, "launch", "lena", "kiro", "--resume"], {
        env: {
          ...process.env,
          AGENT_LOADER_MESH: "0",
          HOME: home,
          AGENT_LOADER_LAUNCH_DIR: launchDir,
          IDENTITY_RUNTIME_URL: fake.url,
          PATH: `${binDir}:${dirname(process.execPath)}:/usr/bin:/bin`,
          KIROIA_AGENTS_DIR: agentsDir,
          STUB_OUT: out,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);

      expect(stderr).toBe("");
      expect(code).toBe(0);
      const argv = readFileSync(out, "utf8").split("\0");
      argv.pop();
      expect(argv).toEqual(["--agent", "anima-lena", "--resume"]);
      expect(JSON.parse(readFileSync(join(agentsDir, "anima-lena.json"), "utf8")).prompt).toBe("# identity of lena\n");
    });
  });
});
