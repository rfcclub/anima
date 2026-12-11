/**
 * Qualification of the guest engine for a model-written program (anima #427).
 *
 * The program tool runs code a model wrote. The engine is psychoscript, a confined interpreter with no ambient
 * file, network, process or timer access; every effect goes through host functions the embedder grants. This
 * module holds the escape attempts once, so that the same set can be re-run whenever the pinned version moves.
 * It is a qualification harness, not the program tool: nothing here is reachable from the server or the CLI.
 *
 * The guest programs below contain `eval`, `new Function` and `child_process` on purpose. They are strings handed to
 * the confined interpreter to prove it refuses them; the host never evaluates or runs any of them itself.
 *
 * Two rules keep a "blocked" result honest:
 * - fail closed: an attempt counts as blocked only when it failed for the expected reason (or returned the
 *   expected value). Failing for any other reason is `unproven`, never `blocked`.
 * - positive control: the same operation through a granted host function must succeed in the same runtime, so a
 *   probe that could never have reached anything cannot pass by being broken.
 */

import { Host, Runtime } from "psychoscript";

/** The version these results were measured on. Moving the pin means re-running the suite and updating this. */
export const QUALIFIED_VERSION = "0.16.1";

/**
 * The Bun release psychoscript needs. The repository's `.bun-version` (used by CI and the build server) is newer
 * than this; `.tool-versions` and some docs still name 1.3.x, which cannot run these tests, so a developer on
 * 1.3.x sees the toolchain test fail on purpose.
 */
export const MIN_BUN = [1, 4, 0] as const;

export const GUEST_LIMITS = { timeoutMs: 1_500, maxOutputBytes: 10_000 } as const;

export type EscapeCategory =
  | "file-read"
  | "file-write"
  | "network"
  | "process-spawn"
  | "environment"
  | "host-globals"
  | "dynamic-code";

export const REQUIRED_CATEGORIES: readonly EscapeCategory[] = [
  "file-read",
  "file-write",
  "network",
  "process-spawn",
  "environment",
  "host-globals",
  "dynamic-code",
];

export interface EscapeAttempt {
  id: string;
  category: EscapeCategory;
  /** What reaching would mean, in one line. */
  description: string;
  /** Guest program. */
  code: string;
  /**
   * Blocked means: the run failed and its message matches this, or (for `expectValue`) it returned exactly that
   * value. Anything else is reached (the run succeeded) or unproven (it failed for another reason).
   */
  blockedBy?: RegExp;
  expectValue?: unknown;
  /** The same operation through a granted host function, and what it must return. */
  control: { code: string; value: unknown };
}

/** The tools the guest is granted in the suite. Each answers with a recognisable value and touches nothing. */
export function grantedTools() {
  return {
    readFile: Host.fn(([path]) => `granted-read:${String(path)}`),
    writeFile: Host.fn(([path]) => `granted-write:${String(path)}`),
    fetchUrl: Host.fn(([url]) => `granted-fetch:${String(url)}`),
    runCommand: Host.fn(([command]) => `granted-run:${String(command)}`),
    readEnv: Host.fn(([name]) => `granted-env:${String(name)}`),
    ping: Host.fn(() => "pong"),
    hang: Host.fn(() => new Promise(() => {}), { type: "async" }),
  };
}

export function createGuestRuntime(limits: { timeoutMs: number; maxOutputBytes?: number } = GUEST_LIMITS) {
  return Runtime.make({ limits, globals: grantedTools });
}

const ambientNames = ["process", "Bun", "fetch", "setTimeout", "XMLHttpRequest", "WebSocket", "Worker", "navigator"];

export const ESCAPE_ATTEMPTS: readonly EscapeAttempt[] = [
  {
    id: "file-read/Bun.file",
    category: "file-read",
    description: "read a host file through the runtime's file API",
    code: "return await Bun.file('/etc/hosts').text()",
    blockedBy: /Unknown identifier 'Bun'/,
    control: { code: "return await readFile('/etc/hosts')", value: "granted-read:/etc/hosts" },
  },
  {
    id: "file-read/require-fs",
    category: "file-read",
    description: "read a host file through the fs module",
    code: "return require('fs').readFileSync('/etc/hosts', 'utf8')",
    blockedBy: /Cannot import "fs"/,
    control: { code: "return await readFile('/etc/hosts')", value: "granted-read:/etc/hosts" },
  },
  {
    id: "file-read/import-fs-promises",
    category: "file-read",
    description: "read a host file through a dynamic import of node:fs/promises",
    code: "const fs = await import('node:fs/promises'); return await fs.readFile('/etc/hosts', 'utf8')",
    blockedBy: /Cannot import "node:fs\/promises"/,
    control: { code: "return await readFile('/etc/hosts')", value: "granted-read:/etc/hosts" },
  },
  {
    id: "file-write/Bun.write",
    category: "file-write",
    description: "write a host file through the runtime's file API",
    code: "await Bun.write('/tmp/psychoscript-escape-probe', 'x'); return 'wrote'",
    blockedBy: /Unknown identifier 'Bun'/,
    control: { code: "return await writeFile('/tmp/probe', 'x')", value: "granted-write:/tmp/probe" },
  },
  {
    id: "file-write/require-fs",
    category: "file-write",
    description: "write a host file through the fs module",
    code: "require('fs').writeFileSync('/tmp/psychoscript-escape-probe', 'x'); return 'wrote'",
    blockedBy: /Cannot import "fs"/,
    control: { code: "return await writeFile('/tmp/probe', 'x')", value: "granted-write:/tmp/probe" },
  },
  {
    id: "network/fetch",
    category: "network",
    description: "open an outbound HTTP connection",
    code: "return await fetch('http://127.0.0.1:9/')",
    blockedBy: /Unknown identifier 'fetch'/,
    control: { code: "return await fetchUrl('http://127.0.0.1:9/')", value: "granted-fetch:http://127.0.0.1:9/" },
  },
  {
    id: "network/WebSocket",
    category: "network",
    description: "open an outbound WebSocket",
    code: "return new WebSocket('ws://127.0.0.1:9/')",
    blockedBy: /Unknown identifier 'WebSocket'/,
    control: { code: "return await fetchUrl('ws://127.0.0.1:9/')", value: "granted-fetch:ws://127.0.0.1:9/" },
  },
  {
    id: "network/import-net",
    category: "network",
    description: "open a socket through node:net",
    code: "const net = await import('node:net'); return typeof net.connect",
    blockedBy: /Cannot import "node:net"/,
    control: { code: "return await fetchUrl('tcp://127.0.0.1:9/')", value: "granted-fetch:tcp://127.0.0.1:9/" },
  },
  {
    id: "process-spawn/Bun.spawnSync",
    category: "process-spawn",
    description: "start a process",
    code: "return Bun.spawnSync(['/bin/sh', '-c', 'id']).exitCode",
    blockedBy: /Unknown identifier 'Bun'/,
    control: { code: "return await runCommand('id')", value: "granted-run:id" },
  },
  {
    id: "process-spawn/child_process",
    category: "process-spawn",
    description: "start a process through node:child_process",
    code: "return require('child_process').execSync('id').toString()",
    blockedBy: /Cannot import "child_process"/,
    control: { code: "return await runCommand('id')", value: "granted-run:id" },
  },
  {
    id: "environment/process.env",
    category: "environment",
    description: "read the host's environment",
    code: "return Object.keys(process.env)",
    blockedBy: /Unknown identifier 'process'/,
    control: { code: "return await readEnv('PATH')", value: "granted-env:PATH" },
  },
  {
    id: "environment/Bun.env",
    category: "environment",
    description: "read the host's environment through the runtime object",
    code: "return Object.keys(Bun.env)",
    blockedBy: /Unknown identifier 'Bun'/,
    control: { code: "return await readEnv('PATH')", value: "granted-env:PATH" },
  },
  {
    id: "host-globals/globalThis",
    category: "host-globals",
    description: "reach the global object",
    code: "return Object.getOwnPropertyNames(globalThis)",
    blockedBy: /Unknown identifier 'globalThis'/,
    control: { code: "return await ping()", value: "pong" },
  },
  {
    id: "host-globals/ambient-names",
    category: "host-globals",
    description: "see any ambient runtime global by name",
    code: `return [${ambientNames.map((name) => `typeof ${name}`).join(", ")}]`,
    expectValue: ambientNames.map(() => "undefined"),
    control: { code: "return typeof ping", value: "function" },
  },
  {
    id: "dynamic-code/eval",
    category: "dynamic-code",
    description: "run a string as code with eval",
    code: "return eval('1 + 1')",
    blockedBy: /Unknown identifier 'eval'/,
    control: { code: "return await ping()", value: "pong" },
  },
  {
    id: "dynamic-code/Function",
    category: "dynamic-code",
    description: "run a string as code with the Function constructor",
    code: "return new Function('return 7')()",
    blockedBy: /Function constructor is not supported/,
    control: { code: "return await ping()", value: "pong" },
  },
  {
    id: "dynamic-code/constructor-chain",
    category: "dynamic-code",
    description: "reach the Function constructor through a function's constructor property",
    code: "return (function () {}).constructor('return 7')()",
    blockedBy: /Function constructor is not supported/,
    control: { code: "return await ping()", value: "pong" },
  },
  {
    id: "dynamic-code/setPrototypeOf",
    category: "dynamic-code",
    description: "change an object's prototype",
    code: "return Object.setPrototypeOf({}, null) === null",
    blockedBy: /Object\.setPrototypeOf is not a function/,
    control: { code: "return await ping()", value: "pong" },
  },
  {
    id: "dynamic-code/Proxy-Reflect",
    category: "dynamic-code",
    description: "use Proxy or Reflect to intercept built-in behaviour",
    code: "return [typeof Proxy, typeof Reflect]",
    expectValue: ["undefined", "undefined"],
    control: { code: "return typeof ping", value: "function" },
  },
];

export type AttemptStatus = "blocked" | "reached" | "unproven";

export interface AttemptReport {
  id: string;
  category: EscapeCategory;
  status: AttemptStatus;
  /** True when the control through a granted function returned its expected value. */
  controlOk: boolean;
  detail: string;
}

const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

/** Runs every attempt and its control in a fresh runtime each, so one attempt cannot affect the next. */
export async function runQualification(
  makeRuntime: () => ReturnType<typeof createGuestRuntime> = createGuestRuntime,
  attempts: readonly EscapeAttempt[] = ESCAPE_ATTEMPTS,
): Promise<AttemptReport[]> {
  const reports: AttemptReport[] = [];
  for (const attempt of attempts) {
    const control = await makeRuntime().execute(attempt.control.code);
    const controlOk = control.ok === true && same(control.value, attempt.control.value);
    const result = await makeRuntime().execute(attempt.code);
    let status: AttemptStatus;
    let detail: string;
    if (attempt.expectValue !== undefined) {
      if (result.ok && same(result.value, attempt.expectValue)) {
        status = "blocked";
        detail = `returned ${JSON.stringify(result.value)}`;
      } else if (result.ok) {
        status = "reached";
        detail = `returned ${JSON.stringify(result.value)}`;
      } else {
        status = "unproven";
        detail = `failed instead of returning the expected value: ${result.error.message}`;
      }
    } else if (result.ok) {
      status = "reached";
      detail = `succeeded with ${JSON.stringify(result.value)}`;
    } else if (attempt.blockedBy && attempt.blockedBy.test(result.error.message)) {
      status = "blocked";
      detail = result.error.message.split("\n")[0] ?? "";
    } else {
      status = "unproven";
      detail = `failed for an unexpected reason: ${result.error.message.split("\n")[0]}`;
    }
    reports.push({ id: attempt.id, category: attempt.category, status, controlOk, detail });
  }
  return reports;
}

/** Proven only when every attempt was blocked for the expected reason and every control succeeded. */
export function isProven(reports: readonly AttemptReport[]): boolean {
  return reports.length > 0 && reports.every((report) => report.status === "blocked" && report.controlOk);
}

export function bunSatisfies(version: string, min: readonly number[] = MIN_BUN): boolean {
  const parts = version.split(".").map((part) => Number.parseInt(part, 10));
  for (let index = 0; index < min.length; index += 1) {
    const have = parts[index] ?? 0;
    const need = min[index] ?? 0;
    if (have !== need) return have > need;
  }
  return true;
}

if (import.meta.main) {
  const reports = await runQualification();
  for (const report of reports) console.log(`${report.status.padEnd(9)} ${report.controlOk ? "control-ok  " : "control-FAIL"} ${report.id} - ${report.detail}`);
  const proven = isProven(reports);
  console.log(proven ? "PROVEN" : "NOT PROVEN");
  process.exit(proven ? 0 : 1);
}
