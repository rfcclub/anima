import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Drives the disposable stdio entry point with the *unmodified* ACP client SDK
 * published by the protocol's authors (`@agentclientprotocol/sdk`, Apache-2.0,
 * Zed Industries) instead of a hand-written JSON-RPC client.
 *
 * The point is the external half of the wire: the handshake, session setup,
 * prompt lifecycle, cancellation and permission prompts are validated by the
 * SDK's own schemas, so a frame this adapter gets wrong fails here even when
 * our own reader would have accepted it. The agent under test is still the
 * scripted fixture; no editor, provider or ANIMA agent is started.
 *
 * The SDK is not a dependency of this repository. The suite looks for it in a
 * few places (or `ANIMA_ACP_SDK_PATH`) and skips, loudly, when it is absent, so
 * the rest of the suite stays installable offline.
 */
const FIXTURE = join(import.meta.dir, "..", "..", "test", "fixtures", "acp-eval-agent.ts");

const CANDIDATES = [
  process.env.ANIMA_ACP_SDK_PATH,
  join(import.meta.dir, "..", "..", "node_modules", "@agentclientprotocol", "sdk"),
  // A machine that has an ACP harness installed carries the reference client.
  "/opt/homebrew/lib/node_modules/prime-agent/node_modules/@agentclientprotocol/sdk",
  "/usr/local/lib/node_modules/prime-agent/node_modules/@agentclientprotocol/sdk",
].filter((candidate): candidate is string => typeof candidate === "string" && candidate !== "");

function sdkEntry(): string | undefined {
  for (const dir of CANDIDATES) {
    const entry = join(dir, "dist", "acp.js");
    if (existsSync(entry)) return entry;
  }
  return undefined;
}

const entry = sdkEntry();
const sdkName = entry === undefined ? undefined : `@agentclientprotocol/sdk ${JSON.parse(
  await Bun.file(join(entry, "..", "..", "package.json")).text(),
).version as string}`;

/** The bits of the SDK surface this suite uses. */
interface AcpSdk {
  PROTOCOL_VERSION: number;
  methods: {
    agent: { initialize: string };
    client: { session: { requestPermission: string } };
  };
  ndJsonStream(output: WritableStream<Uint8Array>, input: ReadableStream<Uint8Array>): unknown;
  client(options?: { name?: string }): AcpClientApp;
}

interface AcpClientApp {
  onRequest(method: string, handler: (context: { params: unknown }) => unknown): AcpClientApp;
  connectWith<T>(stream: unknown, op: (context: AcpClientContext) => Promise<T>): Promise<T>;
}

interface AcpClientContext {
  request(method: string, params: unknown): Promise<Record<string, unknown>>;
  notify(method: string, params: unknown): Promise<void>;
  buildSession(cwd: string): { withSession<T>(op: (session: AcpSession) => Promise<T>): Promise<T> };
}

interface AcpSession {
  sessionId: string;
  prompt(text: string): Promise<{ stopReason: string }>;
  nextUpdate(): Promise<
    | { kind: "stop"; stopReason: string }
    | { kind: "session_update"; update: { sessionUpdate: string } }
  >;
}

interface RequestPermissionParams {
  toolCall: { title: string; [key: string]: unknown };
  options: Array<{ optionId: string; kind: string }>;
}

/** One fixture subprocess wired to one SDK client connection. */
async function connect(onRequestPermission: (params: RequestPermissionParams) => unknown) {
  const acp = (await import(pathToFileURL(entry!).href)) as AcpSdk;
  const proc = Bun.spawn([process.execPath, FIXTURE], {
    env: { PATH: process.env.PATH ?? "", ANIMA_ACP_AGENT: "agent-a" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stream = acp.ndJsonStream(
    new WritableStream<Uint8Array>({
      write(chunk) {
        proc.stdin.write(chunk);
        proc.stdin.flush();
      },
    }),
    proc.stdout as unknown as ReadableStream<Uint8Array>,
  );
  const app = acp
    .client({ name: "anima-acp-eval" })
    .onRequest(acp.methods.client.session.requestPermission, (context) =>
      onRequestPermission(context.params as RequestPermissionParams),
    );
  return {
    acp,
    stream,
    app,
    async stop() {
      proc.stdin.end();
      await proc.exited;
    },
  };
}

describe.skipIf(entry === undefined)(`ACP adapter against the reference client SDK (${sdkName ?? "not installed"})`, () => {
  test("handshake, session creation, a streamed reply and cancellation", async () => {
    const connection = await connect(() => ({ outcome: { outcome: "cancelled" } }));
    try {
      const measured = await connection.app.connectWith(connection.stream, async (ctx) => {
        const init = await ctx.request(connection.acp.methods.agent.initialize, {
          protocolVersion: connection.acp.PROTOCOL_VERSION,
          clientCapabilities: {},
        });
        return ctx.buildSession("/home/user/project").withSession(async (session) => {
          const updates: string[] = [];
          await session.prompt("hi");
          for (;;) {
            const message = await session.nextUpdate();
            if (message.kind === "stop") {
              return { version: init.protocolVersion, updates, stop: message.stopReason, sessionId: session.sessionId };
            }
            updates.push(message.update.sessionUpdate);
          }
        });
      });

      expect(measured.version).toBe(1);
      // The SDK's schemas accepted every frame the adapter wrote.
      expect(measured.updates).toContain("agent_message_chunk");
      expect(measured.updates).toContain("tool_call");
      expect(measured.stop).toBe("end_turn");
      // The session handle is opaque, not a path.
      expect(measured.sessionId).not.toContain("/");
    } finally {
      await connection.stop();
    }
  }, 20_000);

  test("cancellation from the SDK's own session.cancel ends a running turn", async () => {
    const connection = await connect(() => ({ outcome: { outcome: "cancelled" } }));
    try {
      const stop = await connection.app.connectWith(connection.stream, async (ctx) => {
        await ctx.request(connection.acp.methods.agent.initialize, {
          protocolVersion: connection.acp.PROTOCOL_VERSION,
          clientCapabilities: {},
        });
        return ctx.buildSession("/home/user/project").withSession(async (session) => {
          // The fixture's "long" turn only ends when it is cancelled.
          const pending = session.prompt("long turn");
          void pending.catch(() => {});
          await Bun.sleep(30);
          await ctx.notify("session/cancel", { sessionId: session.sessionId });
          const response = await pending;
          return response.stopReason;
        });
      });
      expect(stop).toBe("cancelled");
    } finally {
      await connection.stop();
    }
  }, 20_000);

  test("a cancel while the SDK's permission prompt is pending settles it and frees the session", async () => {
    let asked = 0;
    const seen: RequestPermissionParams[] = [];
    const connection = await connect((params) => {
      asked += 1;
      seen.push(params);
      // The user never answers the first prompt; the turn is cancelled instead.
      // Later prompts are the proof that the session still works, so answer them.
      return asked === 1 ? new Promise(() => {}) : { outcome: { outcome: "cancelled" } };
    });
    try {
      const measured = await connection.app.connectWith(connection.stream, async (ctx) => {
        await ctx.request(connection.acp.methods.agent.initialize, {
          protocolVersion: connection.acp.PROTOCOL_VERSION,
          clientCapabilities: {},
        });
        return ctx.buildSession("/home/user/project").withSession(async (session) => {
          const pending = session.prompt("edit a file");
          // Wait until the SDK has actually received the permission request.
          for (let i = 0; i < 100 && asked === 0; i += 1) await Bun.sleep(5);
          await ctx.notify("session/cancel", { sessionId: session.sessionId });
          const cancelled = await pending;
          // The same session, same process, still accepts a turn.
          const next = await session.prompt("hi again");
          return { cancelled: cancelled.stopReason, next: next.stopReason };
        });
      });

      expect(asked).toBeGreaterThan(0);
      expect(measured.cancelled).toBe("cancelled");
      expect(measured.next).toBe("end_turn");
      // The permission prompt reached the client with the tool's identity only.
      expect(Object.keys(seen[0].toolCall).sort()).toEqual(["kind", "title", "toolCallId"]);
      expect(JSON.stringify(seen)).not.toContain("/home/user");
    } finally {
      await connection.stop();
    }
  }, 20_000);
});
