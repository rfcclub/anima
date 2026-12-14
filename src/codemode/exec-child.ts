/**
 * Guest process for the `exec` tool (rfcclub/anima#273).
 *
 * Runs one checked script on psychoscript, in this process and nowhere else. The only effects the guest can reach are
 * the host functions granted for the session; each of them sends one request line over the host's Unix socket and
 * waits for the answer. The host runs every request through the same path a direct tool call takes, so a script can
 * do nothing a direct call cannot, and a request that is refused comes back as data the script sees as an error.
 *
 * The host kills this process at the script's deadline, so a runaway allocation or a catastrophic regular expression
 * ends with the process rather than a stuck host. Nothing here trusts the script: it is plain JavaScript handed to a
 * confined interpreter with no ambient file, network, process, timer or eval access.
 */

import { Host, Runtime } from "psychoscript";

const MAX_LINE_CHARS = 1_000_000;
const MAX_VALUE_CHARS = 16_000;

interface Config {
  source: string;
  toolNames: string[];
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
      if (buffer.length > MAX_LINE_CHARS) buffer = buffer.slice(buffer.lastIndexOf("\n") + 1);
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
  (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "the script failed";

/** The script's returned value as text, bounded so one huge value cannot fill the host's buffer. */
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

async function main(): Promise<void> {
  const lines = makeLineReader();
  let write: (text: string) => void = () => {};
  let flush: () => void = () => {};
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
  const onClose = () => { lines.end(); resolveClosed(); };

  // The host writes the configuration as the first line after the connection is up.
  try {
    await Bun.connect({
      unix: process.argv[2] ?? "",
      socket: {
        data(_socket, chunk) { lines.feed(chunk); },
        close: onClose,
        end: onClose,
        error: onClose,
      },
      open(socket) {
        write = (text) => { socket.write(text); };
        // Bun buffers a socket write; flush so a line sent just before exit is not lost with the process.
        flush = () => { socket.flush(); };
      },
    } as never);
  } catch (error) {
    process.stderr.write(`the exec guest could not reach the host: ${message(error)}\n`);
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
    for (const resolve of pending.values()) resolve({ text: "Error: the host closed the script", ok: false });
    pending.clear();
    resolveClosed();
  })();

  let nextId = 1;
  const granted = (name: string) =>
    Host.fn(async (args: unknown[], call: { signal: AbortSignal }) => {
      const id = nextId++;
      const answer = new Promise<{ text: string; ok: boolean }>((resolve) => {
        pending.set(id, resolve);
        // The call's own abort (the run was cancelled) ends the wait without an answer; the host has stopped too.
        call.signal.addEventListener("abort", () => {
          const resolveOnce = pending.get(id);
          if (!resolveOnce) return;
          pending.delete(id);
          resolveOnce({ text: "Error: the script was stopped", ok: false });
        }, { once: true });
      });
      const raw = args[0];
      write(`${JSON.stringify({ t: "call", id, name, arguments: JSON.stringify(raw && typeof raw === "object" ? raw : {}) })}\n`);
      return await answer;
    }, { type: "async" });

  // `tools` is the single namespace the script reaches: one async function per granted tool.
  const tools: Record<string, unknown> = {};
  for (const name of config.toolNames) tools[name] = granted(name);
  const globals: Record<string, unknown> = { tools };

  const runtime = Runtime.make({
    limits: {
      timeoutMs: Number.isFinite(config.timeoutMs) ? config.timeoutMs : 30_000,
      maxOutputBytes: Number.isFinite(config.maxOutputBytes) ? config.maxOutputBytes : 16_000,
    },
    translate: { promises: "await" },
    globals: () => globals,
  });

  let done: Record<string, unknown>;
  try {
    const run = await runtime.execute(config.source);
    // Console output is the script's partial result when the deadline stops it, so it always travels back.
    const logs = (run.logs ?? []).join("\n");
    done = run.ok
      ? { t: "done", ok: true, value: boundedValue(run.value), logs }
      : { t: "done", ok: false, error: message(run.error), kind: run.error.kind, logs };
  } catch (error) {
    // `execute` rejects only when the run is aborted (cancelled or timed out at the interpreter's own limit).
    done = { t: "done", ok: false, error: message(error), kind: "AbortError", logs: "" };
  }
  write(`${JSON.stringify(done)}\n`);
  flush();
  await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 200))]);
  await Bun.sleep(50);
  process.exit(0);
}

await main();
