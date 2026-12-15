/**
 * Guest process for the `exec` tool (rfcclub/anima#273).
 *
 * Runs one type-checked script on psychoscript, in this process and nowhere else. The only effects the guest can
 * reach are the host functions granted for the session; each of them sends one request line on standard output and
 * waits for the answer on standard input. The host runs every request through the same path a direct tool call
 * takes, so a script can do nothing a direct call cannot, and a refused call comes back as a value the script sees
 * as `{ ok: false, text }` instead of throwing.
 *
 * The host kills this process at the script's deadline, so a runaway allocation or a catastrophic regular expression
 * ends with the process rather than a stuck host. The interpreter's own limit fires first with a grace window, so a
 * timed-out run still reports its console output and the calls it made.
 */

import { Host, Runtime } from "psychoscript";

interface Config {
  source: string;
  toolNames: string[];
  timeoutMs: number;
  maxOutputBytes: number;
  /** Characters of console output kept; the host applies the same bound to what it reads back. */
  maxLogChars: number;
}

/** Characters of a script's returned value kept before it travels back to the host. */
const MAX_VALUE_CHARS = 16_000;

/** Reads standard input as whole lines, bounded so a hostile answer cannot make the guest buffer without limit. */
function makeReader() {
  const decoder = new TextDecoder();
  const lines: string[] = [];
  const waiting: Array<(line: string | null) => void> = [];
  let buffer = "";
  let ended = false;
  const deliver = () => {
    while (waiting.length > 0) {
      if (lines.length > 0) waiting.shift()!(lines.shift()!);
      else if (ended) waiting.shift()!(null);
      else return;
    }
  };
  return {
    feed(chunk: Uint8Array) {
      buffer += decoder.decode(chunk, { stream: true });
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        lines.push(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
      }
      deliver();
    },
    end() {
      if (buffer) lines.push(buffer);
      buffer = "";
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

/**
 * A failed run reports a diagnostic object (`{ kind, message, location }`), not an Error. Its first line is the
 * message the model reads; the location and stack stay out so one failure is one line.
 */
const diagnosticMessage = (diagnostic: unknown): string => {
  if (diagnostic !== null && typeof diagnostic === "object" && "message" in diagnostic) {
    return message((diagnostic as { message: unknown }).message);
  }
  return message(diagnostic);
};

/**
 * The `console` the guest sees, defined in the program's own space so only text ever crosses to the host: a line is
 * formatted here, then handed to the host's `__anima_log`, which streams it and keeps it inside the bound. Program
 * space also means an odd argument (a promise, a function, a circular object) is formatted rather than refused the way
 * a value crossing to a host function would be.
 */
const CONSOLE_PRELUDE = [
  "const __anima_str = (value) => {",
  "  if (typeof value === 'string') return value;",
  "  if (value === undefined) return 'undefined';",
  "  if (value === null) return 'null';",
  "  try { const json = JSON.stringify(value); return json === undefined ? String(value) : json; } catch { return String(value); }",
  "};",
  "const __anima_fmt = (args) => args.map(__anima_str).join(' ');",
  "const console = {",
  "  log: (...a) => { __anima_log(__anima_fmt(a)); },",
  "  info: (...a) => { __anima_log(__anima_fmt(a)); },",
  "  debug: (...a) => { __anima_log('[debug] ' + __anima_fmt(a)); },",
  "  warn: (...a) => { __anima_log('[warn] ' + __anima_fmt(a)); },",
  "  error: (...a) => { __anima_log('[error] ' + __anima_fmt(a)); },",
  "};",
].join("\n");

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
  const lines = makeReader();
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });

  void (async () => {
    // A reader loop, not `for await`: the stream Bun hands back is not declared async-iterable in the types.
    const reader = Bun.stdin.stream().getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) lines.feed(value);
      }
    } catch {
      // A read error ends the conversation the same way a closed stream does.
    } finally {
      lines.end();
      resolveClosed();
    }
  })();

  const write = (line: string): void => {
    try {
      process.stdout.write(`${line}\n`);
    } catch {
      // The host is gone; the run will end when its answers stop arriving.
    }
  };

  const first = await lines.next();
  if (first === null) return;
  let config: Config;
  try {
    config = JSON.parse(first) as Config;
  } catch {
    write(JSON.stringify({ t: "done", ok: false, error: "the host sent unreadable configuration" }));
    return;
  }

  // Answers to the guest's calls arrive on the same stream as the configuration did.
  const pending = new Map<number, (answer: { text: string; ok: boolean }) => void>();
  const failAll = (text: string) => {
    for (const resolve of pending.values()) resolve({ text, ok: false });
    pending.clear();
  };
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
    // The host is gone; every outstanding call ends so the interpreter can finish.
    failAll("Error: the host closed the script");
    resolveClosed();
  })();

  let nextId = 1;
  const granted = (name: string) =>
    Host.fn(async (args: ReadonlyArray<unknown>) => {
      const id = nextId++;
      const answer = new Promise<{ text: string; ok: boolean }>((resolve) => { pending.set(id, resolve); });
      const raw = args[0];
      const argument = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
      write(JSON.stringify({ t: "call", id, name, arguments: JSON.stringify(argument) }));
      return await answer;
    }, { type: "async" });

  // `tools` is the single namespace the script reaches: one async function per granted tool. Nothing else is
  // granted, so the script has no ambient file, network, process, timer or eval access.
  const tools: Record<string, unknown> = {};
  for (const name of config.toolNames) tools[name] = granted(name);

  // Console output is streamed one line per call as well as kept for the result, so a run the host kills outright
  // still leaves behind everything it printed. The bound is applied here, where the line is made.
  const maxLogChars = Number.isFinite(config.maxLogChars) && config.maxLogChars > 0 ? config.maxLogChars : 4_000;
  const logLines: string[] = [];
  let logChars = 0;
  const recordLog = (text: string): void => {
    if (logChars >= maxLogChars) return;
    const kept = text.length > maxLogChars - logChars ? text.slice(0, maxLogChars - logChars) : text;
    logChars += kept.length + 1;
    logLines.push(kept);
    write(JSON.stringify({ t: "log", text: kept }));
  };
  // The one host function console output crosses: text only, because the console itself formats in program space.
  const emitLog = Host.fn((args: ReadonlyArray<unknown>) => {
    const text = args[0];
    if (typeof text === "string") recordLog(text);
    return null;
  }, { type: "sync" });
  const globals: Record<string, unknown> = { tools, __anima_log: emitLog };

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
    const run = await runtime.execute(`${CONSOLE_PRELUDE}\n${config.source}`);
    // Console output is the script's partial result when the deadline stops it, so it always travels back.
    const logs = logLines.join("\n");
    done = run.ok
      ? { t: "done", ok: true, value: boundedValue(run.value), logs }
      : { t: "done", ok: false, error: diagnosticMessage(run.error), kind: run.error.kind, logs };
  } catch (error) {
    // `execute` rejects only when the run is aborted (cancelled, or timed out at the interpreter's own limit).
    done = { t: "done", ok: false, error: message(error), kind: "AbortError", logs: logLines.join("\n") };
  }
  write(JSON.stringify(done));
  // The result must reach the host before this process exits: a written line is not necessarily a delivered one.
  await Promise.race([closed, Bun.sleep(200)]);
  process.exit(0);
}

await main();
