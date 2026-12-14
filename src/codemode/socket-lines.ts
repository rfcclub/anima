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
