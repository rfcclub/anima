/**
 * Agent bash must not stop processes it did not start. Commands that select processes by name reach every
 * matching process on the host, the runtime included, so they are refused whatever the policy mode.
 *
 * Real process names appear only as text given to the pure check. The wiring test uses a name no process has:
 * without the rule the command really runs.
 */

import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { executeTool, type PolicyViolationRecord } from "../../src/tools/executor";
import { checkKillByName } from "../../src/tools/policy-enforcer";

const check = (command: string) => checkKillByName({ tool: "bash", args: { command } });

describe("checkKillByName", () => {
  const refused = [
    "killall -9 bun",
    "cd /repo && killall -9 bun 2>/dev/null || true && sleep 1 && bun test x.test.ts",
    "pkill -f 'bun src/server.ts'",
    "/usr/bin/pkill node",
    "sudo killall node",
    "sudo -u someone killall node",
    "env -i A=1 pkill node",
    "timeout 5 pkill node",
    "timeout -s KILL 5s pkill node",
    "nice -n 5 pkill node",
    "FOO=1 pkill node",
    "echo bun | xargs killall",
    "echo bun | xargs -n 1 pkill -f",
    "if true; then pkill node; fi",
    "if pkill node; then echo yes; fi",
    "for p in a b; do pkill $p; done",
    "(pkill node)",
    'echo "$(pkill node)"',
    "bash -c 'killall bun'",
    'sh -lc "sleep 1; pkill bun"',
    "eval 'pkill bun'",
    "kill $(pgrep bun)",
    'kill -9 "$(pgrep -f server.js)"',
    "kill -9 `pidof node`",
    "kill $(cat a.pid) $(pgrep bun)",
    "kill $(ps aux | grep bun | awk '{print $2}')",
    "pgrep bun | xargs kill -9",
    "pgrep bun |\n xargs kill",
    "ps aux | grep bun | grep -v grep | awk '{print $2}' | xargs kill -9",
    "(pgrep bun) | xargs kill",
    "kill -9 -1",
    "kill -KILL -- -1",
    "kill -s TERM -1",
    "kill -- -1",
    "command pkill x",
    "command -- pkill x",
    "command -p pkill x",
    "command -v pkill && pkill node",
    "command -v pkill; killall bun",
    'bash -c "command -v pkill; pkill node"',
    "f() { pkill node; }; f",
    "f () { killall node; }",
    "f(){ pkill node; }",
    "f() (pkill node)",
    "function f { pkill node; }",
    "function f() { pkill node; }",
    "f() { kill $(pgrep bun); }",
    "{ pkill node; }",
    "f() { echo hi; }; f; pkill node",
  ];
  for (const command of refused) {
    test(`refuses: ${JSON.stringify(command)}`, () => {
      expect(check(command)).toMatchObject({ allowed: false, rule: "kill-by-name" });
    });
  }

  const allowed = [
    "kill 1234",
    "kill -9 1234",
    "kill -1 1234",
    "kill -s TERM 1234",
    'kill "$!"',
    "kill -- -4321",
    "kill -TERM -4321",
    "kill $(cat server.pid)",
    "cat server.pid | xargs kill",
    "sleep 100 & kill $!",
    "pgrep -fl bun",
    "ps aux | grep bun",
    "pgrep bun; kill 1234",
    "pgrep bun | wc -l && kill 1234",
    "grep -rn killall src",
    "sudo grep pkill /etc/hosts",
    "rg 'pkill|killall' scripts",
    "man pkill",
    "echo $(date) pkill",
    'git commit -m "docs: never run pkill node; use the pid"',
    "cat <<'EOF' > notes.md\nkillall bun\nEOF",
    "# pkill node\necho ok",
    "bash -c 'echo hi'",
    "bash scripts/pkill.sh",
    "command -v pkill",
    "command -V pkill",
    "command -v -- pkill",
    "command -pv pkill",
    "command -p -v pkill",
    "command -v killall pgrep",
    "command -V pkill; echo ok",
    'bash -c "command -v pkill"',
    "f() { echo hi; }; f",
    "f() { echo $(date) pkill; }",
    "function f { echo pkill; }",
    'echo "()" pkill',
    "",
  ];
  for (const command of allowed) {
    test(`allows: ${JSON.stringify(command)}`, () => {
      expect(check(command)).toEqual({ allowed: true });
    });
  }

  test("the refusal names the program and the alternative, not the whole command", () => {
    const d = check("API_TOKEN=abc123 pkill -f secret-name");
    if (d.allowed) throw new Error("expected a refusal");
    expect(d.target).toBe("pkill");
    expect(d.reason).toContain("PID");
    expect(d.reason).not.toContain("abc123");
  });

  test("only bash calls are checked", () => {
    expect(checkKillByName({ tool: "write", args: { path: "a", content: "pkill node" } })).toEqual({ allowed: true });
  });
});

describe("executeTool", () => {
  for (const policy of [null, { allowedRoots: [tmpdir()], enforce: "off" as const }]) {
    test(`refuses before running, with ${policy ? "enforce off" : "no policy"}`, async () => {
      const violations: PolicyViolationRecord[] = [];
      const command = `echo ran-anyway; killall no-such-process-${randomUUID()}`;
      const out = await executeTool({ id: "t", name: "bash", arguments: JSON.stringify({ command }) }, {
        cwd: tmpdir(), agentName: "cleo", policy, logCommand: () => {}, logViolation: (v) => violations.push(v),
      });
      expect(out).toStartWith("Error: policy violation (kill-by-name):");
      expect(out).not.toContain("ran-anyway");
      expect(violations).toEqual([expect.objectContaining({
        event: "policy_violation", agent: "cleo", tool: "bash", rule: "kill-by-name", target: "killall", mode: "block",
      })]);
    });
  }
});
