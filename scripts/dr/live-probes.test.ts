import { expect, test } from "bun:test";
import { checkCrashLoop, checkLaunchd, checkPorts, type PortProbe } from "./checks.ts";

interface CommandRequest {
  command: string;
  args: string[];
  timeoutMs: number;
  maxOutputBytes: number;
}

interface CommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  exitedBeforeTimeout?: boolean;
  truncated?: boolean;
  failed?: boolean;
  error?: string;
}

type PortObservation =
  | { status: "complete"; probe: PortProbe }
  | { status: "unknown"; port: number; reason: string };

type CollectFn = (
  config: { owned: string[]; ports: Record<string, string> },
  options?: {
    run?: (req: CommandRequest) => Promise<CommandResult> | CommandResult;
    uid?: number;
    timeoutMs?: number;
    maxOutputBytes?: number;
  },
) => Promise<{ launchd: { label: string; output: string | null }[]; ports: PortObservation[] }>;

interface LiveProbesModule {
  collectLiveProbes: CollectFn;
  createBunCommandRunner?: (spawnFn?: (cmd: string[], opts: unknown) => unknown) => (req: CommandRequest) => Promise<CommandResult>;
  readBoundedStream?: (
    stream: ReadableStream<Uint8Array> | null,
    maxBytes: number,
    onOverflow: () => void,
  ) => Promise<{ text: string; truncated: boolean; failed: boolean }>;
}

async function loadLiveProbesModule(): Promise<LiveProbesModule | null> {
  try {
    const mod = await import("./live-probes.ts");
    return typeof mod.collectLiveProbes === "function" ? (mod as unknown as LiveProbesModule) : null;
  } catch {
    return null;
  }
}

const ok = (stdout: string, stderr = ""): CommandResult => ({ exitCode: 0, stdout, stderr });

const completeProbes = (obs: PortObservation[]): PortProbe[] =>
  obs.flatMap((entry) => (entry.status === "complete" ? [entry.probe] : []));

test("[AC-1] launchctl probes owned labels with read-only arg array, bounds, and null on failure", async () => {
  const mod = await loadLiveProbesModule();
  expect(mod).not.toBeNull();
  const collectLiveProbes = mod!.collectLiveProbes;
  const calls: CommandRequest[] = [];
  const rawOk = "gui/501/com.example.ok = {\n\tstate = running\n\tpid = 4100\n\truns = 2\n\tlast exit code = 0\n}\n";
  const responses: Record<string, CommandResult | Error> = {
    "gui/501/com.example.ok": ok(rawOk),
    "gui/501/com.example.nonzero": { exitCode: 113, stdout: "", stderr: "Could not find service" },
    "gui/501/com.example.timeout": { exitCode: null, stdout: "", stderr: "", timedOut: true },
    "gui/501/com.example.truncated": { exitCode: 0, stdout: "\tstate = running\n\tpid = 999\n", stderr: "", truncated: true },
    "gui/501/com.example.oversize": ok("x".repeat(257)),
    "gui/501/com.example.err": new Error("spawn EACCES"),
  };

  const snap = await collectLiveProbes(
    {
      owned: [
        "com.example.ok",
        "com.example.nonzero",
        "com.example.timeout",
        "com.example.truncated",
        "com.example.oversize",
        "com.example.err",
      ],
      ports: {},
    },
    {
      uid: 501,
      timeoutMs: 2500,
      maxOutputBytes: 256,
      run: async (req) => {
        calls.push(req);
        const target = req.args[1] ?? "";
        const reply = responses[target];
        if (reply instanceof Error) throw reply;
        return reply ?? { exitCode: 1, stdout: "", stderr: "unexpected" };
      },
    },
  );

  expect(calls).toHaveLength(6);
  for (const call of calls) {
    expect(call.command).toBe("launchctl");
    expect(call.args[0]).toBe("print");
    expect(call.args).toHaveLength(2);
    expect(call.timeoutMs).toBe(2500);
    expect(call.maxOutputBytes).toBe(256);
    expect(call.command).not.toMatch(/sh$/);
  }
  expect(snap.launchd.map((p) => ({ label: p.label, output: p.output }))).toEqual([
    { label: "com.example.ok", output: rawOk },
    { label: "com.example.nonzero", output: null },
    { label: "com.example.timeout", output: null },
    { label: "com.example.truncated", output: null },
    { label: "com.example.oversize", output: null },
    { label: "com.example.err", output: null },
  ]);
  expect(checkLaunchd(snap.launchd)).toEqual([
    { id: "launchd.loaded", subject: "com.example.ok", status: "pass" },
    { id: "launchd.loaded", subject: "com.example.nonzero", status: "unknown" },
    { id: "launchd.loaded", subject: "com.example.timeout", status: "unknown" },
    { id: "launchd.loaded", subject: "com.example.truncated", status: "unknown" },
    { id: "launchd.loaded", subject: "com.example.oversize", status: "unknown" },
    { id: "launchd.loaded", subject: "com.example.err", status: "unknown" },
  ]);
});

test("[AC-2] lsof distinguishes clean no-match from failure, timeout, truncation, and malformed output", async () => {
  const mod = await loadLiveProbesModule();
  expect(mod).not.toBeNull();
  const collectLiveProbes = mod!.collectLiveProbes;
  const calls: CommandRequest[] = [];
  const lsofByPort: Record<string, CommandResult | Error> = {
    "-iTCP:4001": { exitCode: 1, stdout: "", stderr: "" }, // normal macOS lsof no-match
    "-iTCP:4002": { exitCode: 1, stdout: "", stderr: "lsof: WARNING: secret-token-xyz permission denied" },
    "-iTCP:4003": { exitCode: 2, stdout: "", stderr: "" },
    "-iTCP:4004": { exitCode: null, stdout: "", stderr: "", timedOut: true, exitedBeforeTimeout: false },
    "-iTCP:4005": { exitCode: 0, stdout: "p100\nf20\nn127.0.0.1:4005\n", stderr: "", truncated: true },
    "-iTCP:4006": ok("not-valid-lsof-output\n"),
    "-iTCP:4007": new Error("ENOENT /usr/sbin/lsof secret-path"),
    "-iTCP:4008": ok("p100\n" + "f20\nn127.0.0.1:4008\n".repeat(25)),
    "-iTCP:4009": ok("p100\nn127.0.0.1:4009\n"), // missing f record boundary
    "-iTCP:4010": ok("p100\nf20\nn127.0.0.1:4010\nn[::1]:4010\n"), // two n records under one f
    "-iTCP:4011": ok("p100\nf20\nn127.0.0.1:9999\n"), // mismatched port
    "-iTCP:4012": ok("p100\nf20\nn127.0.0.1:4012\nf21\n"), // partial tail (trailing f without n)
    "-iTCP:4014": { exitCode: null, stdout: "", stderr: "", timedOut: true, exitedBeforeTimeout: true },
    "-iTCP:4015": ok("p100\nf20\nn[fe80::1%]:4015\n"), // empty IPv6 zone id
    "-iTCP:4016": ok("p100\nf20\nn[fe80::1%en\x07]:4016\n"), // control char in IPv6 zone id
    "-iTCP:4017": ok("p100\nf20\nn[fe80::1%en 0]:4017\n"), // space in IPv6 zone id
    "-iTCP:4018": ok("p100\nf20\nn[fe80::1%en0:4018\n"), // missing closing bracket
    "-iTCP:4019": ok(`p100\nf20\nn[fe80::1%${"a".repeat(33)}]:4019\n`), // zone id > 32 chars
  };

  const snap = await collectLiveProbes(
    {
      owned: ["com.example.svc"],
      ports: {
        "4001": "com.example.svc",
        "4002": "com.example.svc",
        "4003": "com.example.svc",
        "4004": "com.example.svc",
        "4005": "com.example.svc",
        "4006": "com.example.svc",
        "4007": "com.example.svc",
        "4008": "com.example.svc",
        "4009": "com.example.svc",
        "4010": "com.example.svc",
        "4011": "com.example.svc",
        "4012": "com.example.svc",
        "4014": "com.example.svc",
        "4015": "com.example.svc",
        "4016": "com.example.svc",
        "4017": "com.example.svc",
        "4018": "com.example.svc",
        "4019": "com.example.svc",
      },
    },
    {
      uid: 501,
      timeoutMs: 3000,
      maxOutputBytes: 256,
      run: async (req) => {
        calls.push(req);
        if (req.command === "launchctl") return ok("gui/501/com.example.svc = {\n\tstate = running\n\tpid = 100\n}\n");
        const portFlag = req.args.find((a) => a.startsWith("-iTCP:")) ?? "";
        const reply = lsofByPort[portFlag];
        if (reply instanceof Error) throw reply;
        return reply ?? { exitCode: 1, stdout: "", stderr: "" };
      },
    },
  );

  const lsofCalls = calls.filter((c) => c.command === "lsof");
  expect(lsofCalls).toHaveLength(18);
  for (const call of lsofCalls) {
    expect(call.args).toContain("-nP");
    expect(call.args).toContain("-sTCP:LISTEN");
    const fIdx = call.args.indexOf("-F");
    expect(fIdx).toBeGreaterThanOrEqual(0);
    expect(call.args[fIdx + 1]).toBe("pfn");
    expect(call.timeoutMs).toBe(3000);
    expect(call.maxOutputBytes).toBe(256);
    expect(call.command).not.toMatch(/sh$/);
  }

  expect(snap.ports[0]).toEqual({ status: "complete", probe: { port: 4001, listeners: [] } });
  expect(checkPorts({ "4001": "com.example.svc" }, completeProbes([snap.ports[0]!]))).toEqual([
    { id: "port.owner", subject: "4001", status: "fail", reason: "nothing listens" },
  ]);

  for (const obs of snap.ports.slice(1)) {
    expect(obs.status).toBe("unknown");
    if (obs.status === "unknown") {
      expect(obs.reason.length).toBeGreaterThan(0);
      expect(obs.reason.length).toBeLessThanOrEqual(120);
      expect(obs.reason).not.toContain("secret-token-xyz");
      expect(obs.reason).not.toContain("secret-path");
      expect(obs.reason).not.toContain("not-valid-lsof-output");
    }
  }

  // Distinct timeout reasons: process still running vs exited with pipe held open.
  const port4004 = snap.ports.find((p) => p.status === "unknown" && p.port === 4004);
  const port4014 = snap.ports.find((p) => p.status === "unknown" && p.port === 4014);
  expect(port4004).toEqual({ status: "unknown", port: 4004, reason: "lsof timed out" });
  expect(port4014).toEqual({ status: "unknown", port: 4014, reason: "lsof exited but its output pipe stayed open" });

  // Synthetic stream read error after a valid prefix chunk, with child exit 0, must fail closed.
  expect(typeof mod!.readBoundedStream).toBe("function");
  expect(typeof mod!.createBunCommandRunner).toBe("function");
  const makeFailingStream = (prefix: string): ReadableStream<Uint8Array> => {
    let sent = false;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(new TextEncoder().encode(prefix));
          return;
        }
        controller.error(new Error("EIO synthetic pipe failure"));
      },
    });
  };
  const bounded = await mod!.readBoundedStream!(makeFailingStream("p100\nf20\nn127.0.0.1:4013\n"), 4096, () => {});
  expect(bounded.failed).toBe(true);
  expect(bounded.truncated).toBe(false);

  const syntheticRunner = mod!.createBunCommandRunner!((cmd) => {
    if (cmd[0] === "launchctl") {
      return {
        stdout: new ReadableStream({
          start(c) { c.enqueue(new TextEncoder().encode("gui/501/com.example.svc = {\n\tstate = running\n\tpid = 100\n}\n")); c.close(); },
        }),
        stderr: new ReadableStream({ start(c) { c.close(); } }),
        exited: Promise.resolve(0),
        kill() {},
      };
    }
    return {
      stdout: makeFailingStream("p100\nf20\nn127.0.0.1:4013\n"),
      stderr: new ReadableStream({ start(c) { c.close(); } }),
      exited: Promise.resolve(0),
      kill() {},
    };
  });
  const streamErrSnap = await collectLiveProbes(
    { owned: ["com.example.svc"], ports: { "4013": "com.example.svc" } },
    { uid: 501, run: syntheticRunner },
  );
  expect(streamErrSnap.ports[0]?.status).toBe("unknown");

  // P1-A: a child that traps SIGTERM must be escalated to SIGKILL and settle within deadline + grace, leaving no stray process.
  const realRunner = mod!.createBunCommandRunner!();
  const trapStart = Date.now();
  const trapped = await realRunner({
    command: process.execPath,
    args: ["-e", "process.on('SIGTERM', () => {}); console.log(process.pid); setTimeout(() => {}, 1700);"],
    timeoutMs: 400,
    maxOutputBytes: 4096,
  });
  const trapElapsed = Date.now() - trapStart;
  expect(trapped.timedOut).toBe(true);
  expect(trapped.exitCode).toBeNull();
  expect(trapped.exitedBeforeTimeout).toBe(false);
  expect(trapElapsed).toBeLessThan(1200);
  const trappedPid = Number(trapped.stdout.trim());
  if (Number.isInteger(trappedPid) && trappedPid > 0) {
    let alive = true;
    try { process.kill(trappedPid, 0); } catch { alive = false; }
    expect(alive).toBe(false);
  }
});

test("[AC-3] exact launchd PID renders owner label, deduplicates IPv4/IPv6, and passes pure checks", async () => {
  const mod = await loadLiveProbesModule();
  expect(mod).not.toBeNull();
  const collectLiveProbes = mod!.collectLiveProbes;
  const snap = await collectLiveProbes(
    {
      owned: ["com.example.gateway"],
      ports: {
        "13541": "com.example.gateway",
        "13542": "com.example.gateway",
        "13543": "com.example.gateway",
      },
    },
    {
      uid: 501,
      run: async (req) => {
        if (req.command === "launchctl") {
          return ok("gui/501/com.example.gateway = {\n\tstate = running\n\tpid = 4242\n\truns = 3\n\tlast exit code = 0\n}\n");
        }
        if (req.args.includes("-iTCP:13542")) {
          return ok("p4242\nf23\nn*:13542\n");
        }
        if (req.args.includes("-iTCP:13543")) {
          return ok("p4242\nf24\nn[fe80::1%en0]:13543\n");
        }
        return ok("p4242\nf21\nn127.0.0.1:13541\nf22\nn[::1]:13541\n");
      },
    },
  );

  expect(checkLaunchd(snap.launchd)).toEqual([
    { id: "launchd.loaded", subject: "com.example.gateway", status: "pass" },
  ]);
  expect(checkCrashLoop(snap.launchd, 10_000, { crashRuns: 5, crashWindowMinutes: 10 }, {}).results).toEqual([
    { id: "launchd.crashloop", subject: "com.example.gateway", status: "pass" },
  ]);
  expect(snap.ports).toHaveLength(3);
  expect(snap.ports.every((p) => p.status === "complete")).toBe(true);
  expect(snap.ports[2]).toEqual({
    status: "complete",
    probe: { port: 13543, listeners: ["com.example.gateway pid=4242 (IPv6)"] },
  });
  expect(
    checkPorts(
      { "13541": "com.example.gateway", "13542": "com.example.gateway", "13543": "com.example.gateway" },
      completeProbes(snap.ports),
    ),
  ).toEqual([
    { id: "port.owner", subject: "13541", status: "pass" },
    { id: "port.owner", subject: "13542", status: "pass" },
    { id: "port.owner", subject: "13543", status: "pass" },
  ]);
});

test("[AC-4] distinct foreign listener PIDs fail checkPorts for foreign-only and owner-plus-foreign", async () => {
  const mod = await loadLiveProbesModule();
  expect(mod).not.toBeNull();
  const collectLiveProbes = mod!.collectLiveProbes;
  const snap = await collectLiveProbes(
    {
      owned: ["com.example.svc"],
      ports: {
        "1526": "com.example.svc",
        "1527": "com.example.svc",
      },
    },
    {
      uid: 501,
      run: async (req) => {
        if (req.command === "launchctl") return ok("gui/501/com.example.svc = {\n\tstate = running\n\tpid = 700\n}\n");
        if (req.args.includes("-iTCP:1526")) return ok("p999\nf5\nn127.0.0.1:1526\n");
        return ok("p700\nf10\nn127.0.0.1:1527\np999\nf5\nn[::1]:1527\n");
      },
    },
  );

  expect(snap.ports.every((p) => p.status === "complete")).toBe(true);
  expect(checkPorts({ "1526": "com.example.svc", "1527": "com.example.svc" }, completeProbes(snap.ports))).toEqual([
    { id: "port.owner", subject: "1526", status: "fail", reason: "listener is not com.example.svc" },
    { id: "port.owner", subject: "1527", status: "fail", reason: "foreign listener present" },
  ]);
});

test("[AC-5] missing or ambiguous owner PID, failed launchctl, or bad lsof yields unknown without misreporting others", async () => {
  const mod = await loadLiveProbesModule();
  expect(mod).not.toBeNull();
  const collectLiveProbes = mod!.collectLiveProbes;
  const snap = await collectLiveProbes(
    {
      owned: [
        "com.example.healthy",
        "com.example.failed",
        "com.example.nopid",
        "com.example.dupA",
        "com.example.dupB",
        "com.example.nested",
        "com.example.multipid",
        "com.example.pidzero",
      ],
      ports: {
        "5001": "com.example.healthy",
        "5002": "com.example.failed",
        "5003": "com.example.nopid",
        "5004": "com.example.dupA",
        "5005": "com.example.unconfigured",
        "5006": "com.example.healthy",
        "5007": "com.example.nopid", // clean no-match exit 1 + missing PID -> unknown
        "5008": "com.example.nopid", // clean no-match exit 0 + missing PID -> unknown
        "5009": "com.example.dupA", // clean no-match exit 1 + shared PID -> unknown
        "5010": "com.example.dupA", // clean no-match exit 0 + shared PID -> unknown
        "5011": "com.example.healthy", // clean no-match exit 1 + unique PID -> complete empty
        "5012": "com.example.nested", // nested \t\tpid = 222 under state = waiting -> NOT owned
        "5013": "com.example.multipid", // multiple top-level \tpid lines -> no pid -> unknown
        "5014": "com.example.pidzero", // state = waiting + pid = 0 -> NOT owned
      },
    },
    {
      uid: 501,
      run: async (req) => {
        if (req.command === "launchctl") {
          const target = req.args[1];
          if (target === "gui/501/com.example.healthy") return ok("gui/501/com.example.healthy = {\n\tstate = running\n\tpid = 111\n}\n");
          if (target === "gui/501/com.example.failed") return { exitCode: 1, stdout: "", stderr: "fail" };
          if (target === "gui/501/com.example.nopid") return ok("gui/501/com.example.nopid = {\n\tstate = waiting\n}\n");
          if (target === "gui/501/com.example.dupA") return ok("gui/501/com.example.dupA = {\n\tstate = running\n\tpid = 222\n}\n");
          if (target === "gui/501/com.example.dupB") return ok("gui/501/com.example.dupB = {\n\tstate = running\n\tpid = 222\n}\n");
          if (target === "gui/501/com.example.nested") {
            return ok("gui/501/com.example.nested = {\n\tstate = waiting\n\tproperties = {\n\t\tstate = running\n\t\tpid = 222\n\t}\n}\n");
          }
          if (target === "gui/501/com.example.multipid") {
            return ok("gui/501/com.example.multipid = {\n\tstate = running\n\tpid = 100\n\tpid = 200\n}\n");
          }
          if (target === "gui/501/com.example.pidzero") {
            return ok("gui/501/com.example.pidzero = {\n\tstate = waiting\n\tpid = 0\n}\n");
          }
        }
        if (req.args.includes("-iTCP:5001")) return ok("p111\nf9\nn127.0.0.1:5001\n");
        if (req.args.includes("-iTCP:5002")) return { exitCode: 1, stdout: "", stderr: "" };
        if (req.args.includes("-iTCP:5003")) return ok("p333\nf9\nn127.0.0.1:5003\n");
        if (req.args.includes("-iTCP:5004")) return ok("p222\nf9\nn127.0.0.1:5004\n");
        if (req.args.includes("-iTCP:5005")) return ok("p444\nf9\nn127.0.0.1:5005\n");
        if (req.args.includes("-iTCP:5006")) return ok("p111\nf9\n"); // incomplete: missing socket name
        if (req.args.includes("-iTCP:5007")) return { exitCode: 1, stdout: "", stderr: "" };
        if (req.args.includes("-iTCP:5008")) return ok("");
        if (req.args.includes("-iTCP:5009")) return { exitCode: 1, stdout: "", stderr: "" };
        if (req.args.includes("-iTCP:5010")) return ok("");
        if (req.args.includes("-iTCP:5011")) return { exitCode: 1, stdout: "", stderr: "" };
        if (req.args.includes("-iTCP:5012")) return ok("p222\nf9\nn127.0.0.1:5012\n");
        if (req.args.includes("-iTCP:5013")) return ok("p100\nf9\nn127.0.0.1:5013\n");
        if (req.args.includes("-iTCP:5014")) return ok("p100\nf9\nn127.0.0.1:5014\n");
        return { exitCode: 1, stdout: "", stderr: "" };
      },
    },
  );

  const byPort = new Map(snap.ports.map((p) => [p.status === "complete" ? p.probe.port : p.port, p]));
  expect(byPort.get(5001)?.status).toBe("complete");
  expect(checkPorts({ "5001": "com.example.healthy" }, completeProbes([byPort.get(5001)!]))).toEqual([
    { id: "port.owner", subject: "5001", status: "pass" },
  ]);
  expect(byPort.get(5011)).toEqual({ status: "complete", probe: { port: 5011, listeners: [] } });
  expect(checkPorts({ "5011": "com.example.healthy" }, completeProbes([byPort.get(5011)!]))).toEqual([
    { id: "port.owner", subject: "5011", status: "fail", reason: "nothing listens" },
  ]);
  // AC-1 raw stdout preserved on LaunchdProbe.output, while strict structured view drives checkLaunchd:
  // nested \t\tstate=running/\t\tpid=222, state=waiting+pid=0, and duplicate top-level pid must NOT pass.
  const nestedLaunchd = snap.launchd.find((p) => p.label === "com.example.nested")!;
  const multiPidLaunchd = snap.launchd.find((p) => p.label === "com.example.multipid")!;
  const pidZeroLaunchd = snap.launchd.find((p) => p.label === "com.example.pidzero")!;
  expect(nestedLaunchd.output).toBe("gui/501/com.example.nested = {\n\tstate = waiting\n\tproperties = {\n\t\tstate = running\n\t\tpid = 222\n\t}\n}\n");
  expect(checkLaunchd([nestedLaunchd, multiPidLaunchd, pidZeroLaunchd])).toEqual([
    { id: "launchd.loaded", subject: "com.example.nested", status: "fail", reason: "not running" },
    { id: "launchd.loaded", subject: "com.example.multipid", status: "unknown" },
    { id: "launchd.loaded", subject: "com.example.pidzero", status: "fail", reason: "not running" },
  ]);
  for (const unknownPort of [5002, 5003, 5004, 5005, 5006, 5007, 5008, 5009, 5010, 5012, 5013, 5014]) {
    expect(byPort.get(unknownPort)?.status).toBe("unknown");
  }
});

test("[AC-6] invalid labels or ports are rejected or marked unknown before invoking any command", async () => {
  const mod = await loadLiveProbesModule();
  expect(mod).not.toBeNull();
  const collectLiveProbes = mod!.collectLiveProbes;
  const calls: CommandRequest[] = [];
  const snap = await collectLiveProbes(
    {
      owned: ["com.example/bad", "bad label", "", "../escape"],
      ports: {
        "0": "com.example.valid",
        "70000": "com.example.valid",
        "notaport": "com.example.valid",
        "8080": "bad/label",
      },
    },
    {
      uid: 501,
      run: async (req) => {
        calls.push(req);
        return ok("");
      },
    },
  );

  expect(calls).toHaveLength(0);
  expect(snap.launchd).toHaveLength(4);
  expect(snap.launchd.every((p) => p.output === null)).toBe(true);
  expect(snap.ports).toHaveLength(4);
  expect(snap.ports.every((p) => p.status === "unknown")).toBe(true);
  const invalidEntries = snap.ports.filter((p) => p.status === "unknown" && p.reason === "invalid port");
  expect(invalidEntries.map((p) => (p.status === "unknown" ? p.configuredPort : undefined)).sort()).toEqual([
    "0",
    "70000",
    "notaport",
  ]);

  // Mixed invalid + valid ports: invalid entries stay identifiable (sanitized, length-capped, printable-only)
  // while valid ports still probe and pass unaffected.
  const mixedCalls: CommandRequest[] = [];
  const longBadPort = "x".repeat(90);
  const mixed = await collectLiveProbes(
    {
      owned: ["com.example.svc"],
      ports: {
        "70abc": "com.example.svc",
        "4001": "com.example.svc",
        "bad\nport\x1b[31m": "com.example.svc",
        [longBadPort]: "com.example.svc",
      },
    },
    {
      uid: 501,
      run: async (req) => {
        mixedCalls.push(req);
        if (req.command === "launchctl") {
          return ok("gui/501/com.example.svc = {\n\tstate = running\n\tpid = 777\n}\n");
        }
        return ok("p777\nf10\nn127.0.0.1:4001\n");
      },
    },
  );
  expect(mixedCalls.filter((c) => c.command === "lsof")).toHaveLength(1);
  const goodObs = mixed.ports.find((p) => p.status === "complete");
  expect(goodObs).toEqual({ status: "complete", probe: { port: 4001, listeners: ["com.example.svc pid=777 (IPv4)"] } });
  expect(checkPorts({ "70abc": "com.example.svc", "4001": "com.example.svc" }, completeProbes(mixed.ports))).toEqual([
    { id: "port.owner", subject: "4001", status: "pass" },
  ]);
  const badObs = mixed.ports.filter((p) => p.status === "unknown");
  expect(badObs).toHaveLength(3);
  expect(badObs).toContainEqual({ status: "unknown", port: 0, configuredPort: "70abc", reason: "invalid port" });
  for (const obs of badObs) {
    if (obs.status === "unknown") {
      expect(typeof obs.configuredPort).toBe("string");
      expect(obs.configuredPort!.length).toBeGreaterThan(0);
      expect(obs.configuredPort!.length).toBeLessThanOrEqual(64);
      expect(/^[\x20-\x7e]+$/.test(obs.configuredPort!)).toBe(true);
    }
  }
  const ctrlObs = badObs.find((p) => p.status === "unknown" && p.configuredPort?.startsWith("bad"));
  expect(ctrlObs?.status === "unknown" ? ctrlObs.configuredPort : "").not.toContain("\n");
  expect(ctrlObs?.status === "unknown" ? ctrlObs.configuredPort : "").not.toContain("\x1b");
});
