import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";

/**
 * Drives the disposable stdio entry point as a real subprocess: JSON-RPC lines
 * on its stdin, JSON-RPC lines on its stdout. This is the only way to check
 * that the adapter works when it is not called in-process, which is how an
 * editor uses it.
 *
 * The fixture is a scripted host; it loads no agent and reads no substrate.
 */
const FIXTURE = join(import.meta.dir, "..", "..", "test", "fixtures", "acp-eval-agent.ts");

interface Frame {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

/** One subprocess, one line reader, and helpers to wait for what the test needs. */
async function start() {
  const proc = Bun.spawn([process.execPath, FIXTURE], {
    env: { PATH: process.env.PATH ?? "", TMPDIR: tmpdir(), ANIMA_ACP_AGENT: "agent-a" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const frames: Frame[] = [];
  const waiters: Array<() => void> = [];
  const decoder = new TextDecoder();
  let buffer = "";

  const pump = (async () => {
    for await (const chunk of proc.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      let index = buffer.indexOf("\n");
      while (index !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line !== "") {
          frames.push(JSON.parse(line) as Frame);
          for (const waiter of waiters.splice(0)) waiter();
        }
        index = buffer.indexOf("\n");
      }
    }
  })();

  const waitFor = async (predicate: (frame: Frame) => boolean, ms = 5000): Promise<Frame> => {
    const deadline = Date.now() + ms;
    for (;;) {
      const found = frames.find(predicate);
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`timed out waiting for a frame; saw ${JSON.stringify(frames)}`);
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 10);
      });
    }
  };

  return {
    frames,
    waitFor,
    send: (message: unknown) => {
      proc.stdin.write(`${JSON.stringify(message)}\n`);
      proc.stdin.flush();
    },
    stop: async () => {
      proc.stdin.end();
      await pump;
      await proc.exited;
    },
  };
}

describe("ACP stdio adapter over a real subprocess", () => {
  test("an editor can handshake, open a session, stream a prompt and cancel a turn", async () => {
    const client = await start();
    try {
      client.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
      const init = await client.waitFor((frame) => frame.id === 1);
      expect(init.result?.protocolVersion).toBe(1);

      client.send({ jsonrpc: "2.0", id: 2, method: "authenticate", params: { methodId: "local" } });
      await client.waitFor((frame) => frame.id === 2);

      client.send({ jsonrpc: "2.0", id: 3, method: "session/new", params: { cwd: "/home/user/project", mcpServers: [] } });
      const created = await client.waitFor((frame) => frame.id === 3);
      const sessionId = created.result?.sessionId as string;
      expect(typeof sessionId).toBe("string");

      client.send({ jsonrpc: "2.0", id: 4, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "hi" }] } });
      const done = await client.waitFor((frame) => frame.id === 4);
      expect(done.result?.stopReason).toBe("end_turn");
      const updates = client.frames.filter((frame) => frame.method === "session/update");
      expect(updates.length).toBeGreaterThan(0);

      // A turn that does not finish on its own is cancelled from the client side
      // while the same reader is still reading: this is the deadlock the review found.
      client.send({ jsonrpc: "2.0", id: 5, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "long turn" }] } });
      await Bun.sleep(20);
      client.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
      const cancelled = await client.waitFor((frame) => frame.id === 5);
      expect(cancelled.result?.stopReason).toBe("cancelled");
    } finally {
      await client.stop();
    }
  });

  test("a cancel that arrives while the editor's permission prompt is pending ends the turn", async () => {
    const client = await start();
    try {
      client.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
      await client.waitFor((frame) => frame.id === 1);
      client.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: {} });
      const sessionId = (await client.waitFor((frame) => frame.id === 2)).result?.sessionId as string;

      client.send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "edit a file" }] } });
      const ask = await client.waitFor((frame) => frame.method === "session/request_permission");
      expect(ask.id).toBeDefined();
      // The editor never answers: the user cancels instead.
      client.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
      const cancelled = await client.waitFor((frame) => frame.id === 3);
      expect(cancelled.result?.stopReason).toBe("cancelled");

      // The session is usable again, on the same process.
      client.send({ jsonrpc: "2.0", id: 4, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "hi again" }] } });
      expect((await client.waitFor((frame) => frame.id === 4)).result?.stopReason).toBe("end_turn");
    } finally {
      await client.stop();
    }
  });

  test("the fixture refuses to start without the flag, and no frame carries a local path", async () => {
    const off = Bun.spawn([process.execPath, FIXTURE], {
      env: { PATH: process.env.PATH ?? "", TMPDIR: tmpdir() },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await off.exited).toBe(1);
    expect(await new Response(off.stdout).text()).toBe("");

    const client = await start();
    try {
      client.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
      await client.waitFor((frame) => frame.id === 1);
      client.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/home/user/substrate/agent-a" } });
      await client.waitFor((frame) => frame.id === 2);
      const wire = client.frames.map((frame) => JSON.stringify(frame)).join("\n");
      expect(wire).not.toContain("/home/user");
      expect(wire).not.toContain("/Users/");
    } finally {
      await client.stop();
    }
  });

  test("a host maps ANIMA stop reasons onto ACP's union, never a clean end_turn", async () => {
    const client = await start();
    try {
      client.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
      await client.waitFor((frame) => frame.id === 1);
      client.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: {} });
      const sessionId = (await client.waitFor((frame) => frame.id === 2)).result?.sessionId as string;

      const cases: Array<[string, string]> = [
        ["max_reached", "max_turn_requests"],
        ["interrupted", "cancelled"],
        ["quota", "refusal"],
        ["provider_error", "refusal"],
        ["blocked", "refusal"],
      ];
      let id = 3;
      for (const [animaReason, expected] of cases) {
        const promptId = id++;
        client.send({ jsonrpc: "2.0", id: promptId, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: `fail ${animaReason}` }] } });
        const done = await client.waitFor((frame) => frame.id === promptId);
        expect(done.result?.stopReason).toBe(expected);
        expect(done.result?.stopReason).not.toBe("end_turn");
      }
    } finally {
      await client.stop();
    }
  });
});
