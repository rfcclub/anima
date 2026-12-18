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

const TOOL_NAMES = ["bash", "read", "write", "edit"] as const;
const MAX_VALUE_CHARS = 8_000;
const MAX_LINE_CHARS = 1_000_000;

interface Config {
  script: string;
  socketPath: string;
  timeoutMs: number;
  maxOutputBytes: number;
}

/** Turns a byte stream into newline-delimited lines, with a bounded buffer. */
function makeLineReader() {
  const decoder = new TextDecoder();
  const lines: string[] = [];
  const waiting: Array<(line: string | null) => void> = [];
  let buffer = "";
  let ended = false;
  const deliver = () => {
    while (waiting.length > 0 && lines.length > 0) waiting.shift()!(lines.shift()!);
    if (ended) while (waiting.length > 0) waiting.shift()!(null);
  };
  return {
    feed(chunk: Uint8Array) {
      buffer += decoder.decode(chunk, { stream: true });
      // A line this long is not a tool answer; drop it rather than buffer without bound.
      if (buffer.length > MAX_LINE_CHARS) {
        const cut = buffer.lastIndexOf("\n");
        buffer = cut >= 0 ? buffer.slice(cut + 1) : "";
        if (buffer.length > MAX_LINE_CHARS) buffer = "";
      }
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        lines.push(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf("\n");
      }
      deliver();
    },
    end() {
      if (buffer) lines.push(buffer);
      ended = true;
      deliver();
    },
    next(): Promise<string | null> {
      if (lines.length > 0) return Promise.resolve(lines.shift()!);
      if (ended) return Promise.resolve(null);
      return new Promise((resolve) => { waiting.push(resolve); deliver(); });
    },
  };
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
  const marker = "…[truncated]";
  return json.length > MAX_VALUE_CHARS ? `${json.slice(0, MAX_VALUE_CHARS - marker.length)}${marker}` : json;
}

async function main(): Promise<void> {
  const lines = makeLineReader();
  let write: (text: string) => void = () => {};
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
  const onClose = () => { lines.end(); resolveClosed(); };

  if (typeof Bun === "undefined" || typeof Bun.connect !== "function") {
    process.stderr.write("the program child needs Bun\n");
    process.exit(2);
  }

  // The host writes the configuration as the first line after the connection is up.
  try {
    await Bun.connect({
      unix: process.argv[2] ?? "",
      socket: {
        data(_socket, chunk) { lines.feed(chunk); },
        close: onClose,
        end: onClose,
        error: onClose,
        // The connection is established before `open` resolves; keep the handle so replies can be written.
        open(socket) { write = (text) => { socket.write(text); }; },
      },
    });
  } catch (error) {
    process.stderr.write(`the program child could not reach the host: ${message(error)}\n`);
    process.exit(2);
  }

  const first = await lines.next();
  if (first === null) return;
  let config: Config;
  try {
    config = JSON.parse(first) as Config;
  } catch {
    write(`${JSON.stringify({ t: "done", ok: false, error: "the host sent unreadable configuration" })}\n`);
    return;
  }

  const pending = new Map<number, (answer: { text: string; ok: boolean }) => void>();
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
    for (const resolve of pending.values()) resolve({ text: "Error: the host closed the program", ok: false });
    pending.clear();
    resolveClosed();
  })();

  let nextId = 1;
  const granted = (name: string) =>
    Host.fn(async (args: readonly unknown[]) => {
      const id = nextId++;
      const result = new Promise<{ text: string; ok: boolean }>((resolve) => { pending.set(id, resolve); });
      const raw = args[0];
      write(`${JSON.stringify({ t: "call", id, name, arguments: JSON.stringify(raw && typeof raw === "object" ? raw : {}) })}\n`);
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
  await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 100))]);
  process.exit(0);
}

await main();
