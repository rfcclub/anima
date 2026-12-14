/**
 * Newline framing for the `exec` tool's host/guest channel (rfcclub/anima#273).
 *
 * Both ends speak one JSON value per line. A line longer than the bound is dropped whole and reported with its head,
 * including when it has no newline yet, so a peer can neither make the host buffer without bound nor leave the other
 * end waiting for an answer it will never get. The writer flushes every line, because the guest's answer must reach
 * the wire before the process exits.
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

/** The part of Bun's `FileSink` this module uses. */
export interface Sink {
  write(data: string): number;
  flush(): number | Promise<number>;
}

export interface LineWriter {
  /** Queues one line. Never throws: a peer that has gone away is reported by the reader ending. */
  write(line: string): void;
  /** Resolves once every queued line has been handed to the OS, or after `ms`. */
  flush(ms: number): Promise<void>;
}

/**
 * Writes whole lines to a child's standard input. Every line is followed by a flush, so an answer is on the wire
 * before the child can act on it, and a peer that stops reading cannot make the host queue without bound.
 */
export function makeLineWriter(sink: Sink): LineWriter {
  let tail: Promise<void> = Promise.resolve();
  return {
    write(line: string) {
      tail = tail.then(async () => {
        try {
          sink.write(`${line}\n`);
          await sink.flush();
        } catch {
          // The child is gone; its exit is what the caller reports.
        }
      });
    },
    async flush(ms: number) {
      await Promise.race([tail, new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.())]);
    },
  };
}
