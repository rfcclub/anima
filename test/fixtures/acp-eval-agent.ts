// Disposable stdio entry point for the ACP evaluation (#672). Not discovered as
// a test file: it exists so the prototype can be driven as a real subprocess
// over stdin/stdout instead of only through in-process calls.
//
// It binds the adapter to the process's real stdin/stdout and a scripted host.
// It never loads an agent, never reads the substrate and never runs a provider
// call. It refuses to start unless ANIMA_ACP_AGENT names one agent.
import type { StopReason } from "../../src/agents/run-checkpoint";
import { AcpStdioAdapter, acpEnabled, type AcpHost } from "../../src/acp/stdio-adapter";
import { toAcpStopReason } from "../../src/acp/host-stop-reason";

if (!acpEnabled(process.env)) {
  process.stderr.write("acp evaluation agent is off: set ANIMA_ACP_AGENT\n");
  process.exit(1);
}

/** A scripted stand-in for a room turn. Text is fixed; nothing private is read. */
function fixtureHost(): AcpHost {
  let sessions = 0;
  return {
    newSession: async () => ({ sessionId: `fixture-session-${++sessions}` }),
    cancel: () => {},
    prompt: async (request) => {
      request.onUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "first chunk " },
      });
      if (request.prompt.includes("edit")) {
        // A scripted stand-in for a tool the policy gate would stop: the client
        // is asked, and its answer is only allowed to end the turn early. This
        // fixture enforces no policy of its own; the adapter forwards an offered
        // choice and nothing here turns that choice into a tool run.
        const decision = await request.requestPermission({
          toolCall: { toolCallId: "fixture-tool-1", title: "write a file", kind: "edit" },
          options: [
            { optionId: "reject", name: "Reject", kind: "reject_once" },
            { optionId: "allow", name: "Allow", kind: "allow_once" },
          ],
        });
        if (decision.outcome.outcome === "cancelled" || request.signal.aborted) {
          return { stopReason: "cancelled" };
        }
      }
      // The long prompt never finishes on its own: it waits to be cancelled.
      if (request.prompt.includes("long")) {
        await new Promise<void>((resolve) => {
          if (request.signal.aborted) return resolve();
          request.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { stopReason: "cancelled" };
      }
      if (request.signal.aborted) return { stopReason: "cancelled" };

      const animaReason = ((): StopReason | undefined => {
        if (request.prompt.includes("max_reached")) return "max_reached";
        if (request.prompt.includes("interrupted")) return "interrupted";
        if (request.prompt.includes("quota")) return "quota";
        if (request.prompt.includes("provider_error")) return "provider_error";
        if (request.prompt.includes("blocked")) return "blocked";
        return undefined;
      })();
      if (animaReason !== undefined) {
        return { stopReason: toAcpStopReason(animaReason) };
      }

      request.onUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "fixture-tool-2",
        title: "read a file",
        kind: "read",
        status: "completed",
      });
      request.onUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "second chunk" },
      });
      return { stopReason: "end_turn" };
    },
  };
}

const adapter = new AcpStdioAdapter({
  host: fixtureHost(),
  write: (line) => {
    process.stdout.write(`${line}\n`);
  },
});

// One JSON-RPC message per line, newline-delimited, as ACP clients send it. The
// reader hands each line to the adapter without awaiting it, so a
// `session/cancel` line is read while a prompt is still running.
const decoder = new TextDecoder();
let buffer = "";
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  let index = buffer.indexOf("\n");
  while (index !== -1) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line !== "") void adapter.handleLine(line);
    index = buffer.indexOf("\n");
  }
}
await adapter.idle();
