/**
 * Child entry for the program tool (anima #901, part of #414 and #427).
 *
 * Runs one model-written program on psychoscript, in this process and nowhere else. The only effects the guest can
 * reach are the four host functions the host grants; each of them sends one request line over the host's Unix
 * socket and waits for the answer. The host runs every request through the same path a direct tool call takes, so a
 * script can do nothing a direct call cannot.
 *
 * The host kills this process at the program deadline, so a runaway allocation or a catastrophic regular expression
 * ends with the process, not with a stuck host.
 */

import { Host, Runtime } from "psychoscript";
import { callArguments, makeLineStream, makeSocketWriter, type SocketWriter } from "./socket-lines";

const TOOL_NAMES = ["bash", "read", "write", "edit"] as const;
const MAX_VALUE_CHARS = 8_000;
const MAX_LINE_CHARS = 1_000_000;

interface Config {
  script: string;
  socketPath: string;
  timeoutMs: number;
  maxOutputBytes: number;
}

const message = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "the program failed";

function boundedValue(value: unknown): string {
  let json: string | undefined;
  try {
    json = JSON.stringify(value ?? null);
  } catch {
    return String(value);
  }
  if (json === undefined) return "null";
  return json.length > MAX_VALUE_CHARS ? `${json.slice(0, MAX_VALUE_CHARS)}…[truncated]` : json;
}

type Answer = { text: string; ok: boolean };

async function main(): Promise<void> {
  const pending = new Map<number, (answer: Answer) => void>();
  const failAll = (text: string) => {
    for (const resolve of pending.values()) resolve({ text, ok: false });
    pending.clear();
  };
  // The host caps its replies far below this bound, so a dropped line here is a protocol fault: fail the calls that
  // are waiting rather than leave them waiting for an answer that will never come.
  const lines = makeLineStream({
    maxChars: MAX_LINE_CHARS,
    onOverflow: () => failAll("Error: the host answer was too long"),
  });
  let writer: SocketWriter | undefined;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
  const onClose = () => { lines.end(); failAll("Error: the host closed the program"); resolveClosed(); };

  if (typeof Bun === "undefined" || typeof Bun.connect !== "function") {
    process.stderr.write("the program child needs Bun\n");
    process.exit(2);
  }

  // The host serves exactly one connection and only proves it by the nonce it wrote to this process's standard input
  // (not its command line, which any process in the sandbox can read). Any other process that reaches the socket is
  // refused, so this hello must be the first line this end sends.
  const nonce = (await Bun.stdin.text()).trim();
  try {
    await Bun.connect({
      unix: process.argv[2] ?? "",
      socket: {
        data(_socket, chunk) { lines.feed(chunk); },
        close: onClose,
        end: onClose,
        error: onClose,
        // The connection is established before `open` resolves; keep the writer so replies can be sent.
        open(socket) {
          writer = makeSocketWriter(socket);
          writer.write(`${JSON.stringify({ t: "hello", nonce })}\n`);
        },
        // Bun calls only the handler's own `drain`; a `drain` property set on the socket is never called.
        drain() { writer?.drain(); },
      },
    } as never);
  } catch (error) {
    process.stderr.write(`the program child could not reach the host: ${message(error)}\n`);
    process.exit(2);
  }

  const write = (text: string) => { writer?.write(text); };

  const first = await lines.next();
  if (first === null) return;
  let config: Config;
  try {
    config = JSON.parse(first) as Config;
  } catch {
    write(`${JSON.stringify({ t: "done", ok: false, error: "the host sent unreadable configuration" })}\n`);
    await writer?.flush(100);
    return;
  }

  void (async () => {
    for (;;) {
      const line = await lines.next();
      if (line === null) break;
      let parsed: { t?: string; id?: number; text?: string; ok?: boolean };
      try {
        parsed = JSON.parse(line) as typeof parsed;
      } catch {
        continue;
      }
      if (parsed.t !== "result" || typeof parsed.id !== "number") continue;
      const resolve = pending.get(parsed.id);
      if (!resolve) continue;
      pending.delete(parsed.id);
      resolve({ text: typeof parsed.text === "string" ? parsed.text : "", ok: parsed.ok === true });
    }
    // The host is gone; every outstanding call ends so the runtime can finish.
    failAll("Error: the host closed the program");
    resolveClosed();
  })();

  let nextId = 1;
  const granted = (name: string) =>
    Host.fn(async (args: unknown[]) => {
      const id = nextId++;
      const result = new Promise<Answer>((resolve) => { pending.set(id, resolve); });
      // A script may pass the argument object or the same values positionally; both reach the direct tool unchanged.
      write(`${JSON.stringify({ t: "call", id, name, arguments: JSON.stringify(callArguments(name, args)) })}\n`);
      return await result;
    }, { type: "async" });

  const globals: Record<string, unknown> = {};
  for (const name of TOOL_NAMES) globals[name] = granted(name);

  const runtime = Runtime.make({
    limits: {
      timeoutMs: Number.isFinite(config.timeoutMs) ? config.timeoutMs : 60_000,
      maxOutputBytes: Number.isFinite(config.maxOutputBytes) ? config.maxOutputBytes : 10_000,
    },
    globals: () => globals,
  });

  const run = await runtime.execute(config.script);
  const done = run.ok
    ? { t: "done", ok: true, value: boundedValue(run.value) }
    : { t: "done", ok: false, error: message(run.error) };
  write(`${JSON.stringify(done)}\n`);
  // The result must reach the wire before this process exits.
  await Promise.race([closed, writer?.flush(1_000) ?? Promise.resolve()]);
  process.exit(0);
}

await main();
