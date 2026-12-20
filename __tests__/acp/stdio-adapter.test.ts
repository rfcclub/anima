import { describe, expect, test } from "bun:test";
import {
  AcpStdioAdapter,
  acpEnabled,
  type AcpHost,
  type AcpTurnRequest,
} from "../../src/acp/stdio-adapter";

/**
 * Feeds JSON-RPC lines in and records JSON-RPC lines out.
 *
 * `send` mirrors a stdin reader: it hands the line to the adapter and returns
 * without waiting for the turn, then `idle()` waits for the adapter to finish
 * whatever it started. The reader never awaits a turn, so `session/cancel` can
 * arrive while a prompt is running.
 */
function harness(host: AcpHost) {
  const out: Array<Record<string, unknown>> = [];
  const adapter = new AcpStdioAdapter({
    host,
    write: (line) => out.push(JSON.parse(line) as Record<string, unknown>),
  });
  const raw = (message: unknown) => adapter.handleLine(JSON.stringify(message));
  return {
    adapter,
    out,
    /** Dispatch without awaiting the request, then wait for the adapter to go idle. */
    send: async (message: unknown) => {
      raw(message);
      await adapter.idle();
    },
    request: async (id: number | string, method: string, params?: unknown) =>
      raw({ jsonrpc: "2.0", id, method, params }),
    /** Dispatch without waiting at all, for ordering cancel behind a running turn. */
    dispatch: (message: unknown) => raw(message),
    idle: () => adapter.idle(),
  };
}

function host(overrides: Partial<AcpHost> = {}): AcpHost & { prompts: AcpTurnRequest[] } {
  const prompts: AcpTurnRequest[] = [];
  return {
    prompts,
    newSession: async () => ({ sessionId: "s-1" }),
    prompt: async (request) => {
      prompts.push(request);
      request.onUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "hello" },
      });
      return { stopReason: "end_turn" };
    },
    cancel: async () => {},
    ...overrides,
  };
}

const FRAMES = (out: Array<Record<string, unknown>>) =>
  out.map((line) => JSON.stringify(line)).join("\n");

describe("ACP stdio adapter: the four methods the prototype must answer", () => {
  test("initialize advertises the protocol version and no client file-system access", async () => {
    const { send, out } = harness(host());
    await send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
    const reply = out.at(-1) as { result: { protocolVersion: number; agentCapabilities: Record<string, unknown> } };
    expect(reply.result.protocolVersion).toBe(1);
    // The client must not be told it may read or write the local file system.
    expect(reply.result.agentCapabilities.fs).toBeUndefined();
    expect(reply.result.agentCapabilities.loadSession).toBe(false);
  });

  test("session/new returns a session handle and never an absolute path", async () => {
    const { send, out } = harness(host());
    await send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/home/user/rooms/agent-a", mcpServers: [] } });
    const reply = out.at(-1) as { result: { sessionId: string } };
    // The handle is adapter-owned: the host's own id is never forwarded.
    expect(reply.result.sessionId).toBe("session-1");
    expect(reply.result.sessionId).not.toBe("s-1");
    expect(JSON.stringify(reply)).not.toContain("/home/user");
  });

  test("session/prompt streams one agent_message_chunk and ends the turn", async () => {
    const { send, out } = harness(host());
    await send({ jsonrpc: "2.0", id: 30, method: "session/new", params: {} });
    await send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "hi" }] } });
    const updates = out.filter((line) => line.method === "session/update") as Array<{ params: { update: { sessionUpdate: string } } }>;
    expect(updates.map((line) => line.params.update.sessionUpdate)).toEqual(["agent_message_chunk"]);
    expect(out.at(-1)).toEqual({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } });
  });

  test("a sequential reader still reads session/cancel while a prompt is running", async () => {
    let aborted = false;
    const slow = host({
      prompt: async (request) => {
        await new Promise<void>((resolve) => {
          request.signal.addEventListener("abort", () => {
            aborted = true;
            resolve();
          });
        });
        return { stopReason: request.signal.aborted ? "cancelled" : "end_turn" };
      },
    });
    const { dispatch, idle, request, out } = harness(slow);
    await request(40, "session/new", {});
    await idle();
    // A stdin reader hands each line to the adapter and immediately reads the
    // next one: the prompt line must not hold the reader.
    dispatch({ jsonrpc: "2.0", id: 4, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "long" }] } });
    await Bun.sleep(0);
    dispatch({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "session-1" } });
    await idle();
    expect(aborted).toBe(true);
    expect(out.at(-1)).toEqual({ jsonrpc: "2.0", id: 4, result: { stopReason: "cancelled" } });
  });

  test("session/cancel settles an outstanding permission request", async () => {
    const replies: Array<{ outcome: { outcome: string } }> = [];
    let asked = 0;
    const asking = host({
      prompt: async (request) => {
        // Only the first turn asks: the second turn is the one that proves the
        // session is usable again, so it must not block on a prompt nobody answers.
        if (asked++ > 0) return { stopReason: "end_turn" };
        const decision = await request.requestPermission({
          toolCall: { toolCallId: "t-1", title: "write file", kind: "edit" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        });
        replies.push(decision);
        return { stopReason: request.signal.aborted ? "cancelled" : "end_turn" };
      },
    });
    const { dispatch, idle, out } = harness(asking);
    await dispatch({ jsonrpc: "2.0", id: 50, method: "session/new", params: {} });
    await idle();
    dispatch({ jsonrpc: "2.0", id: 6, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "edit" }] } });
    await Bun.sleep(0);
    expect(out.some((line) => line.method === "session/request_permission")).toBe(true);
    // The client never answers: the editor shows the prompt and the user hits cancel.
    dispatch({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "session-1" } });
    await idle();
    expect(replies).toEqual([{ outcome: { outcome: "cancelled" } }]);
    expect(out.at(-1)).toEqual({ jsonrpc: "2.0", id: 6, result: { stopReason: "cancelled" } });
    // The session is usable again after the cancelled turn.
    await dispatch({ jsonrpc: "2.0", id: 7, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "again" }] } });
    await idle();
    expect(out.filter((line) => line.id === 7 && "result" in line)).toHaveLength(1);
  });

  test("a permission request is a session/request_permission the client answers, not an auto-allow", async () => {
    const replies: Array<{ outcome: { outcome: string; optionId?: string } }> = [];
    const asking = host({
      prompt: async (request) => {
        const decision = await request.requestPermission({
          toolCall: { toolCallId: "t-1", title: "write file", kind: "edit" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        });
        replies.push(decision);
        return { stopReason: "end_turn" };
      },
    });
    const { dispatch, idle, out, adapter } = harness(asking);
    await dispatch({ jsonrpc: "2.0", id: 51, method: "session/new", params: {} });
    await idle();
    dispatch({ jsonrpc: "2.0", id: 8, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "edit" }] } });
    await Bun.sleep(0);
    const ask = out.find((line) => line.method === "session/request_permission") as {
      id: number;
      params: { options: Array<{ optionId: string; kind: string }> };
    };
    expect(ask).toBeDefined();
    // The client is shown adapter-owned option ids, not the host's.
    expect(ask.params.options.map((option) => option.optionId)).toEqual(["option-1", "option-2"]);
    const reject = ask.params.options.find((option) => option.kind === "reject_once")!;
    await adapter.handleLine(JSON.stringify({ jsonrpc: "2.0", id: ask.id, result: { outcome: { outcome: "selected", optionId: reject.optionId } } }));
    await idle();
    // The host's own option id is what reaches the host.
    expect(replies).toEqual([{ outcome: { outcome: "selected", optionId: "reject" } }]);
  });

  test("client file-system and terminal methods are refused, so no local path is served", async () => {
    const { send, out } = harness(host());
    await send({ jsonrpc: "2.0", id: 9, method: "fs/read_text_file", params: { sessionId: "session-1", path: "/etc/passwd" } });
    const reply = out.at(-1) as { error?: { code: number; message: string } };
    expect(reply.error?.code).toBe(-32601);
    expect(JSON.stringify(reply)).not.toContain("/etc/passwd");
  });

  test("a payload that mentions an absolute path is refused at session/new", async () => {
    const { send, out } = harness(host());
    await send({ jsonrpc: "2.0", id: 10, method: "session/new", params: { cwd: "/Users/user/substrate/agent-a" } });
    const reply = out.at(-1) as { error?: { code: number } };
    expect(reply.error?.code).toBe(-32602);
  });
});

describe("ACP stdio adapter: client frames carry only projected fields", () => {
  test("updates are projected to the documented fields, and no private value reaches a frame", async () => {
    const leaky = host({
      prompt: async (request) => {
        request.onUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "wrote to /home/user/rooms/agent-a/notes.md" },
          // Fields outside the projection must not be forwarded.
          substrate: "SUBSTRATE-FIXTURE-VALUE",
          providerToken: "TOKEN-FIXTURE-VALUE",
        });
        request.onUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "t-1",
          title: "read /Users/user/substrate/agent-a/secret.md",
          kind: "read",
          status: "pending",
          rawInput: { path: "/Users/user/substrate/agent-a/secret.md", note: "SUBSTRATE-FIXTURE-VALUE" },
        });
        request.onUpdate({
          // An update type the prototype does not map is dropped, not passed through.
          sessionUpdate: "plan",
          entries: [{ content: "SUBSTRATE-FIXTURE-VALUE" }],
        });
        return { stopReason: "end_turn" };
      },
    });
    const { send, out } = harness(leaky);
    await send({ jsonrpc: "2.0", id: 60, method: "session/new", params: {} });
    await send({ jsonrpc: "2.0", id: 11, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "go" }] } });
    const frames = FRAMES(out);
    expect(frames).not.toContain("SUBSTRATE-FIXTURE-VALUE");
    expect(frames).not.toContain("TOKEN-FIXTURE-VALUE");
    expect(frames).not.toContain("/home/user");
    expect(frames).not.toContain("/Users/user");
    const updates = out.filter((line) => line.method === "session/update") as Array<{
      params: { update: Record<string, unknown> & { content?: { text?: string } } };
    }>;
    expect(updates.map((line) => line.params.update.sessionUpdate)).toEqual(["agent_message_chunk", "tool_call"]);
    expect(Object.keys(updates[1].params.update).sort()).toEqual(["kind", "sessionUpdate", "status", "title", "toolCallId"]);
    expect(updates[0].params.update.content?.text).toContain("<path>");
  });

  test("a scheme-prefixed path is redacted, and prose that looks like one is not", async () => {
    // A path is not made safe by the fact that something precedes it with a
    // colon. `file://`, `source:` and `at:` are all ways a turn can name an
    // absolute path, and the lookbehind that keeps URLs and "and/or" intact
    // must not be the reason a substrate path gets through.
    const leaky = host({
      prompt: async (request) => {
        request.onUpdate({
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: [
              "wrote file:///Users/user/substrate/agent-a/keys.md",
              "source:/Users/user/substrate/agent-a/keys.md",
              "open at:/etc/passwd",
              "host form file://localhost/Users/user/substrate/agent-a/keys.md",
              "bare form file://agent-a/keys.md",
              "jar:file:///Users/user/a.md",
              "view-source:file:///etc/passwd",
              "git+file:///Users/user/a.md",
              "a:b:/etc/passwd",
              "see https://example.com/docs for details",
              "and/or",
            ].join(" "),
          },
        });
        request.onUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "t-3",
          title: "read at:/etc/substrate/notes.md",
          kind: "read",
          status: "pending",
        });
        return { stopReason: "end_turn" };
      },
    });
    const { send, out } = harness(leaky);
    await send({ jsonrpc: "2.0", id: 61, method: "session/new", params: {} });
    await send({ jsonrpc: "2.0", id: 13, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "go" }] } });

    const frames = FRAMES(out);
    // No form of an absolute path reaches a frame.
    expect(frames).not.toContain("/Users/user");
    expect(frames).not.toContain("/etc/passwd");

    const updates = out.filter((line) => line.method === "session/update") as Array<{
      params: { update: Record<string, unknown> & { content?: { text?: string }; title?: string } };
    }>;
    const text = updates[0].params.update.content?.text ?? "";
    // The matched run starts at the scheme, so the scheme goes with it. All three
    // `file:` forms name a local file and none of them survives.
    expect(text.startsWith("wrote <path> <path> open <path> host form <path> bare form <path> <path> <path> <path> <path> see")).toBe(true);
    // The prose cases the boundary exists for stay untouched.
    expect(text).toContain("see https://example.com/docs for details");
    expect(text).toContain("and/or");
    expect(text).not.toContain("file:");
    expect(text).not.toContain("source:");
    expect(text).not.toContain("localhost");
    // Tool titles go through the same filter.
    expect(updates[1].params.update.title).toBe("read <path>");
  });

  test("a policy-denied tool is only offered denial options, and no private path is sent", async () => {
    // The host here stands in for a turn whose policy gate already denied the
    // tool. It therefore offers *only* denial options, and it reports the
    // denial itself: the client's answer is never what decides this turn. What
    // the adapter guarantees is narrower than "policy is enforced" — it can
    // only forward an option the request itself listed (see the unoffered-id
    // test), so the client cannot invent the allow this host never offered.
    const answers: string[] = [];
    const asking = host({
      prompt: async (request) => {
        const decision = await request.requestPermission({
          toolCall: {
            toolCallId: "t-2",
            title: "write /home/user/rooms/agent-a/substrate/notes.md",
            kind: "edit",
            rawInput: { path: "/home/user/rooms/agent-a/substrate/notes.md", value: "SUBSTRATE-FIXTURE-VALUE" },
          },
          options: [
            { optionId: "reject", name: "Reject", kind: "reject_once" },
            { optionId: "reject-always", name: "Reject always", kind: "reject_always" },
          ],
        });
        answers.push(decision.outcome.optionId ?? decision.outcome.outcome);
        // Independent of the client's answer: the gate said no, so the turn is
        // a refusal. Nothing the client can say turns this into an `end_turn`.
        return { stopReason: "refusal" };
      },
    });
    const { dispatch, idle, out, adapter } = harness(asking);
    await dispatch({ jsonrpc: "2.0", id: 61, method: "session/new", params: {} });
    await idle();
    dispatch({ jsonrpc: "2.0", id: 12, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "edit" }] } });
    await Bun.sleep(0);
    const frames = FRAMES(out);
    expect(frames).not.toContain("SUBSTRATE-FIXTURE-VALUE");
    expect(frames).not.toContain("/home/user");
    const ask = out.find((line) => line.method === "session/request_permission") as {
      id: number;
      params: { toolCall: Record<string, unknown>; options: Array<Record<string, unknown>> };
    };
    // Only the documented permission fields are forwarded: no tool input, no path.
    expect(Object.keys(ask.params.toolCall).sort()).toEqual(["kind", "title", "toolCallId"]);
    expect(ask.params.options.every((option) => Object.keys(option).sort().join(",") === "kind,name,optionId")).toBe(true);
    expect(ask.params.toolCall.title).toContain("<path>");
    // No allow option is offered at all, because the gate denied the tool. The
    // only answers a client can give are denials.
    expect(ask.params.options.map((option) => option.kind)).toEqual(["reject_once", "reject_always"]);

    // The client rejects the tool; the host had already decided the refusal.
    const firstReject = (ask.params.options[0] as { optionId: string }).optionId;
    expect(firstReject).toBe("option-1");
    await adapter.handleLine(JSON.stringify({ jsonrpc: "2.0", id: ask.id, result: { outcome: { outcome: "selected", optionId: firstReject } } }));
    await idle();
    // The host's own option id is what it receives back.
    expect(answers).toEqual(["reject"]);
    expect(out.at(-1)).toEqual({ jsonrpc: "2.0", id: 12, result: { stopReason: "refusal" } });
    expect(out.at(-1)).not.toEqual({ jsonrpc: "2.0", id: 12, result: { stopReason: "end_turn" } });
  });

  test("host fields outside ACP's own unions never reach a frame", async () => {
    // ACP defines `ToolKind`, `ToolCallStatus` and `StopReason` as closed
    // unions. A host string outside them is host text, not a protocol value, so
    // a path put there must not be forwarded. The reference SDK would strip an
    // invalid member on its own, which hides whether the text was sent at all,
    // so this asserts the adapter's frames directly.
    const answers: string[] = [];
    const leaky = host({
      prompt: async (request) => {
        request.onUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "t-union",
          title: "x",
          kind: "/home/user/substrate/KIND",
          status: "/home/user/substrate/STATUS",
        });
        const decision = await request.requestPermission({
          toolCall: { toolCallId: "t-union", title: "x", kind: "/home/user/substrate/PKIND" },
          options: [{ optionId: "reject", name: "Reject", kind: "reject_once" }],
        });
        answers.push(decision.outcome.optionId ?? decision.outcome.outcome);
        return { stopReason: "end_turn /home/user/substrate/STOP" };
      },
    });
    const { dispatch, idle, out, adapter } = harness(leaky);
    await dispatch({ jsonrpc: "2.0", id: 90, method: "session/new", params: {} });
    await idle();
    dispatch({ jsonrpc: "2.0", id: 91, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "go" }] } });
    await Bun.sleep(0);

    // No frame carries the host text in any of the three fields.
    expect(FRAMES(out)).not.toContain("/home/user");

    const update = out.find((line) => line.method === "session/update") as {
      params: { update: Record<string, unknown> };
    };
    expect(update.params.update.kind).toBeUndefined();
    expect(update.params.update.status).toBeUndefined();

    const ask = out.find((line) => line.method === "session/request_permission") as {
      id: number;
      params: { toolCall: Record<string, unknown>; options: Array<{ optionId: string }> };
    };
    expect(ask.params.toolCall.kind).toBeUndefined();
    expect(Object.keys(ask.params.toolCall).sort()).toEqual(["title", "toolCallId"]);

    // Answer the prompt so the turn can finish and report its stop reason.
    const choice = ask.params.options[0].optionId;
    await adapter.handleLine(JSON.stringify({ jsonrpc: "2.0", id: ask.id, result: { outcome: { outcome: "selected", optionId: choice } } }));
    await idle();
    expect(answers).toEqual(["reject"]);
    // A stop reason outside ACP's union fails closed as `refusal`, never as
    // `end_turn` and never as the host's text.
    expect(out.find((line) => line.id === 91)).toEqual({ jsonrpc: "2.0", id: 91, result: { stopReason: "refusal" } });
  });

  test("a throwing host.cancel does not break the read loop", async () => {
    const broken = host({
      prompt: async (request) => {
        await new Promise<void>((resolve) => {
          request.signal.addEventListener("abort", () => resolve());
        });
        return { stopReason: "cancelled" };
      },
      cancel: () => {
        throw new Error("host cancel failed");
      },
    });
    const { dispatch, idle, out } = harness(broken);
    await dispatch({ jsonrpc: "2.0", id: 62, method: "session/new", params: {} });
    await idle();
    dispatch({ jsonrpc: "2.0", id: 13, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "long" }] } });
    await Bun.sleep(0);
    dispatch({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "session-1" } });
    await idle();
    // The adapter still answers the turn, and stays usable afterwards.
    expect(out.at(-1)).toEqual({ jsonrpc: "2.0", id: 13, result: { stopReason: "cancelled" } });
    dispatch({ jsonrpc: "2.0", id: 14, method: "initialize", params: {} });
    await idle();
    expect(out.at(-1)).toMatchObject({ id: 14 });
  });

  test("a host that rejects after cancellation still settles the prompt as cancelled", async () => {
    // The turn runner may reject once it observes an already-aborted signal
    // instead of returning a stop reason. ACP expects an aborted prompt to
    // settle with `stopReason: "cancelled"`, so the abort must win over the
    // rejection; only a failure without an abort stays an internal error.
    const rejecting = host({
      prompt: async (request) => {
        await new Promise<void>((resolve) => {
          if (request.signal.aborted) return resolve();
          request.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        throw new Error("turn runner aborted");
      },
    });
    const { dispatch, idle, out } = harness(rejecting);
    await dispatch({ jsonrpc: "2.0", id: 63, method: "session/new", params: {} });
    await idle();
    dispatch({ jsonrpc: "2.0", id: 15, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "long" }] } });
    await Bun.sleep(0);
    dispatch({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "session-1" } });
    await idle();
    expect(out.at(-1)).toEqual({ jsonrpc: "2.0", id: 15, result: { stopReason: "cancelled" } });
    // The host's failure text is not forwarded, and the session stays usable.
    expect(JSON.stringify(out)).not.toContain("turn runner aborted");
    dispatch({ jsonrpc: "2.0", id: 16, method: "initialize", params: {} });
    await idle();
    expect(out.at(-1)).toMatchObject({ id: 16 });
  });

  test("a host that resolves after cancellation still settles the prompt as cancelled", async () => {
    // The sibling of the rejecting-host case: a runner may observe an aborted
    // signal and then return its normal stop reason instead of throwing. The
    // turn was cancelled, so the client must not be told `end_turn`.
    const resolving = host({
      prompt: async (request) => {
        // Only the cancelled turn waits; the follow-up turn returns at once and
        // proves the session is usable again.
        if (request.prompt.includes("long")) {
          await new Promise<void>((resolve) => {
            if (request.signal.aborted) return resolve();
            request.signal.addEventListener("abort", () => resolve(), { once: true });
          });
        }
        return { stopReason: "end_turn" };
      },
    });
    const { dispatch, idle, out } = harness(resolving);
    await dispatch({ jsonrpc: "2.0", id: 65, method: "session/new", params: {} });
    await idle();
    dispatch({ jsonrpc: "2.0", id: 18, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "long" }] } });
    await Bun.sleep(0);
    dispatch({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "session-1" } });
    await idle();
    expect(out.at(-1)).toEqual({ jsonrpc: "2.0", id: 18, result: { stopReason: "cancelled" } });
    // The session stays usable for the next turn.
    dispatch({ jsonrpc: "2.0", id: 19, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "hi" }] } });
    await idle();
    expect(out.filter((line) => line.id === 19 && "result" in line)).toHaveLength(1);
  });

  test("a host that fails without a cancellation is still an internal error", async () => {
    const failing = host({
      prompt: async () => {
        throw new Error("turn runner failed");
      },
    });
    const { send, out } = harness(failing);
    await send({ jsonrpc: "2.0", id: 64, method: "session/new", params: {} });
    await send({ jsonrpc: "2.0", id: 17, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "hi" }] } });
    const turnReply = out.at(-1) as { result?: unknown; error?: { code: number; message: string } };
    expect(turnReply.result).toBeUndefined();
    expect(turnReply.error?.code).toBe(-32603);
    expect(turnReply.error?.message).toBe("the turn failed");
    expect(JSON.stringify(out)).not.toContain("turn runner failed");
  });

  test("an unmapped host stop reason settles as refusal", async () => {
    const { send, out } = harness(
      host({
        prompt: async () => ({ stopReason: "provider_error" }) as never,
      }),
    );
    await send({ jsonrpc: "2.0", id: 70, method: "session/new", params: {} });
    await send({ jsonrpc: "2.0", id: 71, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "go" }] } });
    expect(out.find((line) => line.id === 71)).toEqual({ jsonrpc: "2.0", id: 71, result: { stopReason: "refusal" } });
  });

  test("path redaction leaves URLs, ratios and and/or alone", async () => {
    const text = "use TCP/IP and/or 50/50, see http://x.com/a and src/foo.ts but not /home/user/x";
    const { send, out } = harness(
      host({
        prompt: async (request) => {
          request.onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
          return { stopReason: "end_turn" };
        },
      }),
    );
    await send({ jsonrpc: "2.0", id: 72, method: "session/new", params: {} });
    await send({ jsonrpc: "2.0", id: 73, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "go" }] } });
    const update = out.find((line) => line.method === "session/update") as { params: { update: { content: { text: string } } } };
    expect(update.params.update.content.text).toBe("use TCP/IP and/or 50/50, see http://x.com/a and src/foo.ts but not <path>");
  });
});

describe("ACP is off unless the flag names one agent", () => {
  test("no flag means disabled", () => {
    expect(acpEnabled({})).toBe(false);
  });
  test("the flag must name an agent", () => {
    expect(acpEnabled({ ANIMA_ACP_AGENT: "agent-a" })).toBe(true);
    expect(acpEnabled({ ANIMA_ACP_AGENT: "" })).toBe(false);
    expect(acpEnabled({ ANIMA_ACP_AGENT: "../agent-a" })).toBe(false);
  });
});

describe("ACP stdio adapter: a client that breaks the protocol is not read as a cancel", () => {
  test("session/cancel that carries an id gets a JSON-RPC reply instead of hanging", async () => {
    const slow = host({
      prompt: async (request) => {
        await new Promise<void>((resolve) => {
          if (request.signal.aborted) return resolve();
          request.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { stopReason: "cancelled" };
      },
    });
    const { dispatch, idle, request, out } = harness(slow);
    await request(41, "session/new", {});
    await idle();
    dispatch({ jsonrpc: "2.0", id: 42, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "long" }] } });
    await Bun.sleep(0);
    // A client that sends `session/cancel` as a request waits for a reply.
    dispatch({ jsonrpc: "2.0", id: 43, method: "session/cancel", params: { sessionId: "session-1" } });
    await idle();
    const cancelReply = out.find((line) => line.id === 43);
    expect(cancelReply).toBeDefined();
    expect(cancelReply).toHaveProperty("result");
    expect(cancelReply).not.toHaveProperty("error");
    // The turn it cancelled still ends with its own reply.
    expect(out.at(-1)).toEqual({ jsonrpc: "2.0", id: 42, result: { stopReason: "cancelled" } });
  });

  test("an error answer to session/request_permission fails the turn instead of looking like a cancel", async () => {
    const replies: Array<{ outcome: { outcome: string } }> = [];
    const asking = host({
      prompt: async (request) => {
        const decision = await request.requestPermission({
          toolCall: { toolCallId: "t-1", title: "write file", kind: "edit" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        });
        replies.push(decision);
        return { stopReason: "end_turn" };
      },
    });
    const { dispatch, idle, out, adapter } = harness(asking);
    await dispatch({ jsonrpc: "2.0", id: 44, method: "session/new", params: {} });
    await idle();
    dispatch({ jsonrpc: "2.0", id: 45, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "edit" }] } });
    await Bun.sleep(0);
    const ask = out.find((line) => line.method === "session/request_permission") as { id: number };
    expect(ask).toBeDefined();
    // A JSON-RPC error answer is a protocol violation, not "the user declined".
    await adapter.handleLine(JSON.stringify({ jsonrpc: "2.0", id: ask.id, error: { code: -32603, message: "client exploded" } }));
    await idle();
    // The turn surfaces the failure; it is not reported as an end or a cancel.
    const turnReply = out.find((line) => line.id === 45) as { result?: { stopReason?: string }; error?: { code: number } };
    expect(turnReply.result).toBeUndefined();
    expect(turnReply.error?.code).toBe(-32603);
    expect(JSON.stringify(out)).not.toContain("client exploded");
    // The host never got a synthetic "cancelled" answer to treat as a decline.
    expect(replies).toEqual([]);
  });

  test("a client rejection is the final outcome of the prompt, never an allow", async () => {
    const rejected: string[] = [];
    const asking = host({
      prompt: async (request) => {
        const decision = await request.requestPermission({
          toolCall: { toolCallId: "t-3", title: "write file", kind: "edit" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        });
        rejected.push(decision.outcome.optionId ?? decision.outcome.outcome);
        return { stopReason: decision.outcome.optionId === "allow" ? "end_turn" : "refusal" };
      },
    });
    const { dispatch, idle, out, adapter } = harness(asking);
    await dispatch({ jsonrpc: "2.0", id: 46, method: "session/new", params: {} });
    await idle();
    dispatch({ jsonrpc: "2.0", id: 47, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "edit" }] } });
    await Bun.sleep(0);
    const ask = out.find((line) => line.method === "session/request_permission") as {
      id: number;
      params: { options: Array<{ optionId: string; kind: string }> };
    };
    const reject = ask.params.options.find((option) => option.kind === "reject_once")!;
    await adapter.handleLine(JSON.stringify({ jsonrpc: "2.0", id: ask.id, result: { outcome: { outcome: "selected", optionId: reject.optionId } } }));
    await idle();
    expect(rejected).toEqual(["reject"]);
    expect(out.at(-1)).toEqual({ jsonrpc: "2.0", id: 47, result: { stopReason: "refusal" } });
    expect(out.at(-1)).not.toEqual({ jsonrpc: "2.0", id: 47, result: { stopReason: "end_turn" } });
  });

  test("a permission answer naming an option the request never offered is not an allow", async () => {
    // The client may only choose among the options the adapter sent. A client
    // that invents an option id must not be able to hand the host an "allow"
    // the existing policy gate never offered.
    const answers: string[] = [];
    let asked = 0;
    const asking = host({
      prompt: async (request) => {
        // Only the first turn asks, so the proof that the session still works
        // does not block on a prompt nobody answers.
        if (asked++ > 0) return { stopReason: "end_turn" };
        const decision = await request.requestPermission({
          toolCall: { toolCallId: "t-4", title: "write file", kind: "edit" },
          options: [
            { optionId: "reject", name: "Reject", kind: "reject_once" },
            { optionId: "reject-always", name: "Reject always", kind: "reject_always" },
          ],
        });
        answers.push(decision.outcome.optionId ?? decision.outcome.outcome);
        return { stopReason: decision.outcome.optionId === "allow" ? "end_turn" : "refusal" };
      },
    });
    const { dispatch, idle, out, adapter } = harness(asking);
    await dispatch({ jsonrpc: "2.0", id: 80, method: "session/new", params: {} });
    await idle();
    dispatch({ jsonrpc: "2.0", id: 81, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "edit" }] } });
    await Bun.sleep(0);
    const ask = out.find((line) => line.method === "session/request_permission") as { id: number };
    expect(ask).toBeDefined();
    // Neither of these options was offered: no allow id was ever sent to the
    // client, so an invented `option-9` must not become one on the host side.
    await adapter.handleLine(JSON.stringify({ jsonrpc: "2.0", id: ask.id, result: { outcome: { outcome: "selected", optionId: "option-9" } } }));
    await idle();
    expect(answers).toEqual(["cancelled"]);
    expect(out.at(-1)).toEqual({ jsonrpc: "2.0", id: 81, result: { stopReason: "refusal" } });
    expect(out.at(-1)).not.toEqual({ jsonrpc: "2.0", id: 81, result: { stopReason: "end_turn" } });
    // The session stays usable for the next prompt.
    dispatch({ jsonrpc: "2.0", id: 82, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "again" }] } });
    await idle();
    expect(out.filter((line) => line.id === 82 && "result" in line)).toHaveLength(1);
  });

  test("a permission answer with an unknown outcome shape is settled as cancelled", async () => {
    const answers: string[] = [];
    const asking = host({
      prompt: async (request) => {
        const decision = await request.requestPermission({
          toolCall: { toolCallId: "t-5", title: "write file", kind: "edit" },
          options: [
            { optionId: "reject", name: "Reject", kind: "reject_once" },
            { optionId: "allow", name: "Allow", kind: "allow_once" },
          ],
        });
        answers.push(decision.outcome.outcome);
        return { stopReason: "refusal" };
      },
    });
    const { dispatch, idle, out, adapter } = harness(asking);
    await dispatch({ jsonrpc: "2.0", id: 83, method: "session/new", params: {} });
    await idle();
    for (const [turnId, result] of [
      [84, { outcome: { outcome: "granted", optionId: "allow" } }],
      [85, { outcome: { outcome: "selected" } }],
      [86, { outcome: "selected" }],
      [87, {}],
    ] as Array<[number, unknown]>) {
      dispatch({ jsonrpc: "2.0", id: turnId, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "edit" }] } });
      await Bun.sleep(0);
      const ask = out.filter((line) => line.method === "session/request_permission").at(-1) as { id: number };
      expect(ask).toBeDefined();
      await adapter.handleLine(JSON.stringify({ jsonrpc: "2.0", id: ask.id, result }));
      await idle();
      expect(out.find((line) => line.id === turnId)).toHaveProperty("result");
    }
    // Every malformed answer became a non-allow outcome; none was passed through.
    expect(answers).toEqual(["cancelled", "cancelled", "cancelled", "cancelled"]);
  });
});

describe("ACP stdio adapter: a client-supplied working directory is never mapped or echoed", () => {
  const REFUSED = [
    "/home/user/substrate/agent-a",
    "/srv/secrets/keys",
    "/Users/user/.ssh",
    "/Users/user/.config/anima",
  ];

  for (const cwd of REFUSED) {
    test(`session/new refuses a cwd naming ${cwd.split("/").pop()}`, async () => {
      const { send, out } = harness(host());
      await send({ jsonrpc: "2.0", id: 70, method: "session/new", params: { cwd, mcpServers: [] } });
      const reply = out.at(-1) as { error?: { code: number; message: string }; result?: unknown };
      expect(reply.error?.code).toBe(-32602);
      expect(reply.result).toBeUndefined();
      // The refusal does not repeat the path or the segment the client sent.
      const frame = JSON.stringify(reply);
      expect(frame).not.toContain(cwd);
      for (const segment of cwd.split("/").filter(Boolean)) expect(frame).not.toContain(segment);
    });
  }
});

describe("ACP stdio adapter: host-provided identifiers and option fields are projected", () => {
  const PRIVATE = "/home/user/secrets/key";

  test("a host session id is replaced by an adapter-owned opaque id", async () => {
    const { send, out } = harness(host({ newSession: async () => ({ sessionId: PRIVATE }) }));
    await send({ jsonrpc: "2.0", id: 90, method: "session/new", params: {} });
    const reply = out.at(-1) as { result: { sessionId: string } };
    expect(reply.result.sessionId).toBe("session-1");
    expect(reply.result.sessionId).not.toContain(PRIVATE);
    expect(JSON.stringify(out)).not.toContain(PRIVATE);

    // The client handle must still drive the turn, while the host sees its own
    // private id on the host side of the seam.
    await send({ jsonrpc: "2.0", id: 91, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "hi" }] } });
    const prompt = (out.find((line) => line.id === 91) as { result: { stopReason: string } });
    expect(prompt.result.stopReason).toBe("end_turn");
    expect(JSON.stringify(out)).not.toContain(PRIVATE);
  });

  test("host tool-call ids become adapter-owned opaque ids in updates and permission requests", async () => {
    const { dispatch, idle, out, adapter } = harness(host({
      prompt: async (request) => {
        request.onUpdate({
          sessionUpdate: "tool_call",
          toolCallId: PRIVATE,
          title: "read",
          kind: "read",
          status: "pending",
        });
        const decision = await request.requestPermission({
          toolCall: { toolCallId: PRIVATE, title: "read", kind: "read" },
          options: [
            { optionId: `${PRIVATE}/allow`, name: "Allow", kind: "allow_once" },
            { optionId: `${PRIVATE}/reject`, name: "Reject", kind: "reject_once" },
          ],
        });
        return { stopReason: decision.outcome.outcome === "selected" ? "end_turn" : "refusal" };
      },
    }));
    await dispatch({ jsonrpc: "2.0", id: 92, method: "session/new", params: {} });
    await idle();
    dispatch({ jsonrpc: "2.0", id: 93, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "go" }] } });
    await Bun.sleep(0);
    const frames = FRAMES(out);
    expect(frames).not.toContain(PRIVATE);

    const update = out.find((line) => line.method === "session/update") as {
      params: { update: Record<string, unknown> };
    };
    expect(update.params.update.toolCallId).toBe("tool-1");

    const ask = out.find((line) => line.method === "session/request_permission") as {
      id: number;
      params: { toolCall: { toolCallId: string }; options: Array<{ optionId: string; name: string; kind: string }> };
    };
    expect(ask.params.toolCall.toolCallId).toBe("tool-1");
    expect(ask.params.options.map((option) => option.optionId)).toEqual(["option-1", "option-2"]);
    // Option names are host text: these carry no path, so they pass through unchanged.
    expect(ask.params.options.map((option) => option.name)).toEqual(["Allow", "Reject"]);

    // The answer is mapped back to the host's own option id.
    await adapter.handleLine(JSON.stringify({ jsonrpc: "2.0", id: ask.id, result: { outcome: { outcome: "selected", optionId: "option-2" } } }));
    await idle();
    expect(out.at(-1)).toEqual({ jsonrpc: "2.0", id: 93, result: { stopReason: "end_turn" } });
  });

  test("a permission option name carrying a private path is sanitized, and a bad kind is dropped", async () => {
    const answers: string[] = [];
    const { dispatch, idle, out, adapter } = harness(host({
      prompt: async (request) => {
        const decision = await request.requestPermission({
          toolCall: { toolCallId: "t-1", title: "x", kind: "read" },
          options: [
            { optionId: "allow", name: PRIVATE, kind: "allow_once" },
            // An option kind outside ACP's union is not forwarded at all.
            { optionId: "bad", name: "Bad", kind: PRIVATE },
          ],
        });
        answers.push(decision.outcome.optionId ?? decision.outcome.outcome);
        return { stopReason: "end_turn" };
      },
    }));
    await dispatch({ jsonrpc: "2.0", id: 94, method: "session/new", params: {} });
    await idle();
    dispatch({ jsonrpc: "2.0", id: 95, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "go" }] } });
    await Bun.sleep(0);
    expect(FRAMES(out)).not.toContain(PRIVATE);
    const ask = out.find((line) => line.method === "session/request_permission") as {
      id: number;
      params: { options: Array<{ optionId: string; name: string; kind: string }> };
    };
    expect(ask.params.options).toHaveLength(1);
    expect(ask.params.options[0].name).toBe("<path>");
    expect(ask.params.options[0].kind).toBe("allow_once");

    await adapter.handleLine(JSON.stringify({ jsonrpc: "2.0", id: ask.id, result: { outcome: { outcome: "selected", optionId: "option-1" } } }));
    await idle();
    // The adapter maps the opaque id back to the host's own option id.
    expect(answers).toEqual(["allow"]);
    expect(FRAMES(out)).not.toContain(PRIVATE);
  });
});

describe("ACP stdio adapter: host-supplied identifiers and option fields are projected", () => {
  test("a host session id, tool-call id and option id that carry a private path never reach a frame", async () => {
    const SECRET_SESSION = "/home/user/secrets/session";
    const SECRET_TOOL = "/home/user/secrets/tool";
    const SECRET_OPTION = "/home/user/secrets/option";
    const SECRET_NAME = "/home/user/secrets/key";
    const replies: Array<{ outcome: { outcome: string; optionId?: string } }> = [];
    const leaky = host({
      newSession: async () => ({ sessionId: SECRET_SESSION }),
      prompt: async (request) => {
        request.onUpdate({
          sessionUpdate: "tool_call",
          toolCallId: SECRET_TOOL,
          title: "read key",
          kind: "read",
        });
        const decision = await request.requestPermission({
          toolCall: { toolCallId: SECRET_TOOL, title: "read key", kind: "read" },
          options: [{ optionId: SECRET_OPTION, name: `Allow ${SECRET_NAME}`, kind: "allow_once" }],
        });
        replies.push(decision);
        return { stopReason: "end_turn" };
      },
    });
    const { dispatch, idle, out, adapter } = harness(leaky);
    await dispatch({ jsonrpc: "2.0", id: 201, method: "session/new", params: {} });
    await idle();
    const created = out.find((line) => line.id === 201) as { result: { sessionId: string } };
    // The client gets an adapter-owned handle, never the host's value.
    expect(created.result.sessionId).toBe("session-1");
    expect(JSON.stringify(created)).not.toContain("/home/user");

    dispatch({ jsonrpc: "2.0", id: 202, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "go" }] } });
    await Bun.sleep(0);

    // The update's tool-call id is an adapter-owned stable alias.
    const update = out.find((line) => line.method === "session/update") as {
      params: { sessionId: string; update: Record<string, unknown> };
    };
    expect(update.params.sessionId).toBe("session-1");
    expect(update.params.update.toolCallId).toBe("tool-1");

    // The permission request carries aliases and a path-redacted option name.
    const ask = out.find((line) => line.method === "session/request_permission") as {
      id: number;
      params: { sessionId: string; toolCall: Record<string, unknown>; options: Array<Record<string, unknown>> };
    };
    expect(ask.params.sessionId).toBe("session-1");
    expect(ask.params.toolCall.toolCallId).toBe("tool-1");
    expect(ask.params.options).toEqual([{ optionId: "option-1", name: "Allow <path>", kind: "allow_once" }]);
    expect(JSON.stringify(ask)).not.toContain("/home/user");

    await adapter.handleLine(JSON.stringify({ jsonrpc: "2.0", id: ask.id, result: { outcome: { outcome: "selected", optionId: "option-1" } } }));
    await idle();
    // The host receives its own option id back through the internal mapping.
    expect(replies).toEqual([{ outcome: { outcome: "selected", optionId: SECRET_OPTION } }]);
    // No frame on the wire carries any of the injected values.
    for (const secret of [SECRET_SESSION, SECRET_TOOL, SECRET_OPTION, SECRET_NAME]) {
      expect(FRAMES(out)).not.toContain(secret);
    }
  });
});

describe("ACP is off unless the flag names a bare agent", () => {
  test("a path-like or empty value is not an agent", () => {
    expect(acpEnabled({ ANIMA_ACP_AGENT: "" })).toBe(false);
    expect(acpEnabled({ ANIMA_ACP_AGENT: ".agent" })).toBe(false);
    expect(acpEnabled({ ANIMA_ACP_AGENT: "../agent-a" })).toBe(false);
  });
});

describe("ACP stdio adapter: a host that sends malformed fields does not crash the turn", () => {
  test("a non-string permission tool title and option name are redacted, not thrown on", async () => {
    // The permission prompt carries host text, but a host can hand the adapter
    // a value that is not a string at all (an already-parsed input object, say).
    // `redactPaths` only accepts strings, so the projection must guard the field
    // the same way `projectUpdate` guards a tool-call title: otherwise a
    // TypeError escapes the turn and the client is never answered.
    const answers: string[] = [];
    const { dispatch, idle, out, adapter } = harness(host({
      prompt: async (request) => {
        const decision = await request.requestPermission({
          toolCall: { toolCallId: "t-1", title: { path: "/home/user/secrets/key" } as unknown as string, kind: "read" },
          options: [
            { optionId: "allow", name: { text: "/home/user/secrets/key" } as unknown as string, kind: "allow_once" },
          ],
        });
        answers.push(decision.outcome.optionId ?? decision.outcome.outcome);
        return { stopReason: "end_turn" };
      },
    }));
    await dispatch({ jsonrpc: "2.0", id: 210, method: "session/new", params: {} });
    await idle();
    dispatch({ jsonrpc: "2.0", id: 211, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "go" }] } });
    await Bun.sleep(0);

    const ask = out.find((line) => line.method === "session/request_permission") as {
      id: number;
      params: { toolCall: Record<string, unknown>; options: Array<Record<string, unknown>> };
    };
    expect(ask).toBeDefined();
    // Neither malformed field is forwarded as an object, and no private value leaks.
    expect(ask.params.toolCall.title).toBe("");
    expect(ask.params.options[0].name).toBe("");
    expect(FRAMES(out)).not.toContain("/home/user");

    await adapter.handleLine(JSON.stringify({ jsonrpc: "2.0", id: ask.id, result: { outcome: { outcome: "selected", optionId: "option-1" } } }));
    await idle();
    // The turn still settles instead of failing as an internal error.
    expect(answers).toEqual(["allow"]);
    expect(out.at(-1)).toEqual({ jsonrpc: "2.0", id: 211, result: { stopReason: "end_turn" } });
  });

  test("a host.cancel that never settles does not hold the read loop open", async () => {
    // A host whose `cancel` never resolves must not keep the cancel request (or
    // any later one) in `inflight`: `idle()` would never return and a reader
    // waiting for shutdown would stall.
    const stuck = host({
      prompt: async (request) => {
        await new Promise<void>((resolve) => {
          request.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { stopReason: "cancelled" };
      },
      cancel: () => new Promise<void>(() => {}),
    });
    const { dispatch, idle, out } = harness(stuck);
    await dispatch({ jsonrpc: "2.0", id: 220, method: "session/new", params: {} });
    await idle();
    dispatch({ jsonrpc: "2.0", id: 221, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "long" }] } });
    await Bun.sleep(0);
    dispatch({ jsonrpc: "2.0", id: 222, method: "session/cancel", params: { sessionId: "session-1" } });

    // The turn and the cancel reply both settle even though the host never answers.
    await idle();
    expect(out.find((line) => line.id === 221)).toEqual({ jsonrpc: "2.0", id: 221, result: { stopReason: "cancelled" } });
    expect(out.find((line) => line.id === 222)).toEqual({ jsonrpc: "2.0", id: 222, result: {} });
    // And the adapter is still usable afterwards.
    await dispatch({ jsonrpc: "2.0", id: 223, method: "initialize", params: {} });
    await idle();
    expect(out.at(-1)).toMatchObject({ id: 223 });
  });

  test("path redaction covers file URIs and label:/path forms", async () => {
    const text = "open file:///home/user/secrets/key and path:/home/user/x but keep http://x.com/a";
    const { send, out } = harness(
      host({
        prompt: async (request) => {
          request.onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
          return { stopReason: "end_turn" };
        },
      }),
    );
    await send({ jsonrpc: "2.0", id: 80, method: "session/new", params: {} });
    await send({ jsonrpc: "2.0", id: 81, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "go" }] } });
    const update = out.find((line) => line.method === "session/update") as { params: { update: { content: { text: string } } } };
    expect(update.params.update.content.text).toBe("open <path> and <path> but keep http://x.com/a");
  });

  test("a URL carrying an absolute path in its query, fragment or empty authority is redacted", async () => {
    const cases = [
      ["https://example.com/?next=/Users/user/keys.md", "<path>"],
      ["https://example.com/#/Users/user", "<path>"],
      ["https:///etc/passwd", "<path>"],
      ["http:///Users/user", "<path>"],
    ];
    for (const [input, expected] of cases) {
      const { send, out } = harness(
        host({
          prompt: async (request) => {
            request.onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: input } });
            return { stopReason: "end_turn" };
          },
        }),
      );
      await send({ jsonrpc: "2.0", id: 1, method: "session/new", params: {} });
      await send({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "go" }] } });
      const update = out.find((line) => line.method === "session/update") as { params: { update: { content: { text: string } } } };
      expect(update.params.update.content.text).toBe(expected);
    }
  });

  test("a permission request with no forwardable option is settled as cancelled and never sent", async () => {
    const answers: string[] = [];
    const { send, out } = harness(
      host({
        prompt: async (request) => {
          const decision = await request.requestPermission({
            toolCall: { toolCallId: "t-9", title: "run tool" },
            options: [{ optionId: "x", name: "X", kind: "bogus" as never }],
          });
          answers.push(decision.outcome.outcome);
          return { stopReason: "refusal" };
        },
      }),
    );
    await send({ jsonrpc: "2.0", id: 1, method: "session/new", params: {} });
    await send({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "go" }] } });
    expect(out.some((line) => line.method === "session/request_permission")).toBe(false);
    expect(answers).toEqual(["cancelled"]);
    expect(out.find((line) => line.id === 2)).toMatchObject({ result: { stopReason: "refusal" } });
  });

  test("a permission request after session/cancel settles cancelled and frees the session", async () => {
    const replies: Array<{ outcome: { outcome: string } }> = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { dispatch, idle, out } = harness(
      host({
        prompt: async (request) => {
          await gate;
          replies.push(
            await request.requestPermission({
              toolCall: { toolCallId: "t-1", title: "write", kind: "edit" },
              options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
            }),
          );
          return { stopReason: "cancelled" };
        },
      }),
    );
    await dispatch({ jsonrpc: "2.0", id: 90, method: "session/new", params: {} });
    await idle();
    dispatch({ jsonrpc: "2.0", id: 91, method: "session/prompt", params: { sessionId: "session-1", prompt: [{ type: "text", text: "x" }] } });
    await Bun.sleep(0);
    dispatch({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "session-1" } });
    release();
    await idle();
    expect(replies).toEqual([{ outcome: { outcome: "cancelled" } }]);
    expect(out.some((line) => line.method === "session/request_permission")).toBe(false);
    expect(out.find((line) => line.id === 91)).toEqual({ jsonrpc: "2.0", id: 91, result: { stopReason: "cancelled" } });
  });
});
