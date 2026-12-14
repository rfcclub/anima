/**
 * Newline framing, backpressure-aware writes and inner-call arguments for the program tool's Unix socket
 * (anima #901).
 *
 * Both ends speak newline-delimited JSON. A line longer than the bound is dropped whole and reported with its head,
 * including when it has no newline yet, so a peer can neither make the host buffer without bound nor leave the
 * other end waiting for an answer. `Bun` socket writes are unbuffered and may accept only part of a buffer (a 2 MB
 * write into a fresh socket accepts about 8 KB), so the remainder is held and sent again from the socket handler's
 * `drain`. Assigning a `drain` property to the socket object does nothing: Bun only calls the handler's own `drain`.
 */

export interface LineStream {
  feed(chunk: Uint8Array): void;
  /** End of input: a final unterminated line is delivered unless it was over the bound. */
  end(): void;
  next(): Promise<string | null>;
}

/** Characters kept from the start of a dropped line, so the caller can still name the call it belonged to. */
const HEAD_CHARS = 256;

/**
 * A bounded newline-delimited line reader. An over-long line is dropped (never buffered) and `onOverflow` receives
 * its head; the reader then resumes at the next newline.
 */
export function makeLineStream(options: { maxChars: number; onOverflow?: (head: string) => void }): LineStream {
  const { maxChars, onOverflow } = options;
  const decoder = new TextDecoder();
  const lines: string[] = [];
  const waiting: Array<(line: string | null) => void> = [];
  let buffer = "";
  let ended = false;
  let dropping = false;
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
      // The rest of an over-long line is still arriving: discard through its newline before reading lines again.
      if (dropping) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) { buffer = ""; deliver(); return; }
        buffer = buffer.slice(newline + 1);
        dropping = false;
      }
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.length > maxChars) onOverflow?.(line.slice(0, HEAD_CHARS));
        else lines.push(line);
        index = buffer.indexOf("\n");
      }
      // A line with no newline yet is bounded too: drop it now rather than let it grow without limit.
      if (buffer.length > maxChars) {
        const head = buffer.slice(0, HEAD_CHARS);
        buffer = "";
        dropping = true;
        onOverflow?.(head);
      }
      deliver();
    },
    end() {
      if (buffer && !dropping) {
        if (buffer.length > maxChars) onOverflow?.(buffer.slice(0, HEAD_CHARS));
        else lines.push(buffer);
      }
      buffer = "";
      dropping = false;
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

export interface SocketWriter {
  write(text: string): void;
  /** Sends the rest of a partially accepted write; call it from the socket handler's `drain`. */
  drain(): void;
  /** Bytes written but not yet accepted by the socket. */
  pending(): number;
  /** Resolves once every written byte has been accepted, or after `ms` (a peer that never reads must not hang us). */
  flush(ms: number): Promise<void>;
}

/**
 * Writes every byte to a non-blocking socket. `socket.write` may accept only part of a buffer; the remainder is
 * kept and sent on `drain`, so a large inner call is never truncated on the wire.
 */
export function makeSocketWriter(socket: { write(data: Uint8Array): number }): SocketWriter {
  const encoder = new TextEncoder();
  let pending: Uint8Array | null = null;
  const flushed: Array<() => void> = [];
  const settle = () => {
    if (pending) return;
    for (const resolve of flushed.splice(0)) resolve();
  };
  const send = (bytes: Uint8Array) => {
    const written = socket.write(bytes);
    if (written >= 0 && written < bytes.byteLength) pending = bytes.subarray(written);
    else pending = null;
  };
  return {
    write(text: string) {
      const bytes = encoder.encode(text);
      if (!pending) { send(bytes); settle(); return; }
      const merged = new Uint8Array(pending.byteLength + bytes.byteLength);
      merged.set(pending);
      merged.set(bytes, pending.byteLength);
      pending = merged;
    },
    drain() {
      if (!pending) return;
      const rest = pending;
      pending = null;
      send(rest);
      settle();
    },
    pending() { return pending?.byteLength ?? 0; },
    flush(ms: number) {
      if (!pending) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          const at = flushed.indexOf(done);
          if (at >= 0) flushed.splice(at, 1);
          resolve();
        }, ms);
        const done = () => { clearTimeout(timer); resolve(); };
        flushed.push(done);
      });
    },
  };
}

/** The parameters of each inner tool, in the order a positional call passes them. */
const POSITIONAL: Record<string, readonly string[]> = {
  bash: ["command"],
  read: ["path", "offset", "limit"],
  write: ["path", "content"],
  edit: ["path", "old_string", "new_string"],
};

/**
 * One call's arguments as the direct tool takes them. A script may pass the argument object
 * (`write({ path, content })`), which is what the definition describes, or the same values positionally
 * (`write('a.txt', 'hello')`). Both are accepted; a call with neither shape becomes an empty object, so the direct
 * tool reports the missing key itself.
 */
export function callArguments(name: string, args: readonly unknown[]): Record<string, unknown> {
  if (args.length === 1 && args[0] !== null && typeof args[0] === "object" && !Array.isArray(args[0])) {
    return args[0] as Record<string, unknown>;
  }
  const order = POSITIONAL[name] ?? [];
  const out: Record<string, unknown> = {};
  for (let index = 0; index < args.length; index += 1) {
    const key = order[index];
    if (key !== undefined && args[index] !== undefined) out[key] = args[index];
  }
  return out;
}

export interface Channel { reply(line: string): void; end(): void }

/** A connection's socket as far as this module uses it. */
interface Peer {
  write(data: string | Uint8Array): number;
  end(): void;
}

export interface ProgramSocket {
  /** The program child's connection, resolved once it has sent the nonce the host gave it. */
  accepted: Promise<Channel>;
  /** Resolves once every reply written so far reached the wire, or after `ms`. */
  flushed(ms: number): Promise<void>;
  close(): void;
}

/** The longest `hello` line a candidate connection may send before it is refused. */
const MAX_HELLO_BYTES = 512;
/**
 * How many connections may be waiting to prove themselves at once. The real child is one of them, so reaching this
 * bound means others are holding the socket open; further connections are refused rather than tracked without limit.
 */
const MAX_CANDIDATES = 8;

function isHello(line: string, nonce: string): boolean {
  try {
    const parsed: unknown = JSON.parse(line);
    return !!parsed && typeof parsed === "object" && (parsed as { t?: unknown; nonce?: unknown }).t === "hello"
      && (parsed as { nonce?: unknown }).nonce === nonce;
  } catch {
    return false;
  }
}

/**
 * The host end of the program socket, inside the work's temporary directory (the only socket grant a work tool has).
 *
 * `Bun.listen` runs these handlers for every accepted connection, so anything else in the work sandbox that can reach
 * the temporary directory (an inner `bash`, a second program) can connect too. Identity is therefore proved, not
 * assumed: each connection must send one `hello` line carrying the nonce the host wrote to its child's standard input,
 * and every other connection is refused and closed. Only the proved connection's bytes are read as protocol lines and
 * only its writer answers, so another process cannot take over a reply. A connection that arrives first
 * and sends nothing (or the wrong nonce) never locks out the real child.
 *
 * The writer lives beside the handler because Bun calls only the handler's own `drain`; a `drain` property set on the
 * socket object is never called.
 */
export function listenProgramSocket(path: string, inbox: LineStream, nonce: string): ProgramSocket {
  let settle!: (channel: Channel) => void;
  const accepted = new Promise<Channel>((resolve) => { settle = resolve; });
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const refused = encoder.encode(`${JSON.stringify({ t: "error", error: "this socket serves one program connection" })}\n`);
  /** The connection that proved the nonce; every other connection is a candidate until it closes. */
  let owner: unknown;
  let writer: SocketWriter | undefined;
  const candidates = new Map<unknown, Uint8Array>();

  const refuse = (socket: Peer) => {
    try { socket.write(refused); socket.end(); } catch { /* already gone */ }
  };
  const accept = (socket: Peer) => {
    owner = socket;
    const out = makeSocketWriter(socket);
    writer = out;
    settle({
      reply: (line) => { try { out.write(`${line}\n`); } catch { /* the child is gone */ } },
      // Every reply written so far must reach the wire before the socket closes.
      end: () => { void out.flush(500).then(() => { try { socket.end(); } catch { /* already closed */ } }); },
    });
  };

  const server = Bun.listen({
    unix: path,
    socket: {
      data(socket, chunk) {
        if (socket === owner) { inbox.feed(chunk); return; }
        const previous = candidates.get(socket);
        if (previous === undefined) { refuse(socket); return; }
        const buffered = new Uint8Array(previous.byteLength + chunk.byteLength);
        buffered.set(previous);
        buffered.set(chunk, previous.byteLength);
        const newline = buffered.indexOf(10);
        if (newline < 0) {
          // Still waiting for the hello line; an over-long candidate is refused rather than buffered.
          if (buffered.byteLength > MAX_HELLO_BYTES) { candidates.delete(socket); refuse(socket); return; }
          candidates.set(socket, buffered);
          return;
        }
        candidates.delete(socket);
        if (!isHello(decoder.decode(buffered.subarray(0, newline)), nonce)) { refuse(socket); return; }
        accept(socket);
        // Bytes that arrived with the hello line are the child's first protocol line.
        const rest = buffered.subarray(newline + 1);
        if (rest.byteLength > 0) inbox.feed(rest);
      },
      open(socket) {
        // One program, one proved connection: a later connection is refused without ever seeing the configuration.
        if (owner !== undefined || candidates.size >= MAX_CANDIDATES) { refuse(socket); return; }
        candidates.set(socket, new Uint8Array(0));
      },
      drain(socket) { if (socket === owner) writer?.drain(); },
      close(socket) {
        candidates.delete(socket);
        if (socket === owner) inbox.end();
      },
      error(socket) {
        candidates.delete(socket);
        if (socket === owner) inbox.end();
      },
    },
  });

  return {
    accepted,
    // Stopping the listener would cut off a partly written reply, so the caller waits for the wire first.
    flushed: (ms) => writer?.flush(ms) ?? Promise.resolve(),
    close: () => { try { server.stop(true); } catch { /* already stopped */ } },
  };
}
