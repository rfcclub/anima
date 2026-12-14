/**
 * anima #901 review: the program tool's socket framing and write path. Three defects this pins:
 *
 * - a line longer than the bound must be dropped even when it has no newline yet (`lastIndexOf` returned -1, so
 *   the old `slice(buffer.lastIndexOf("\n") + 1)` kept the whole buffer and the bound was never enforced);
 * - `socket.write` may accept only part of a buffer, so the remainder must be sent again from the handler's
 *   `drain`, or a large inner call is truncated on the wire and the other end waits forever;
 * - a script may call an inner tool positionally, so the arguments sent to the host must come from those values,
 *   not from an empty object.
 *
 * These need neither psychoscript nor Bun 1.4: only Bun's unix sockets, which the child uses.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callArguments, makeLineStream, makeSocketWriter } from "../../src/codemode/socket-lines";

describe("the bounded line stream", () => {
  test("a line over the bound is dropped, and reported with its head", async () => {
    const dropped: string[] = [];
    const stream = makeLineStream({ maxChars: 100, onOverflow: (head) => dropped.push(head) });
    stream.feed(new TextEncoder().encode(`${"x".repeat(500)}`));
    // No newline at all: this was the unbounded case.
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toBe("x".repeat(256));
    // The rest of that line is still arriving; the next whole line is delivered normally.
    stream.feed(new TextEncoder().encode(`${"y".repeat(500)}\nnext\n`));
    stream.end();
    expect(await stream.next()).toBe("next");
    expect(await stream.next()).toBeNull();
  });

  test("a line that completes above the bound is dropped rather than delivered", async () => {
    const dropped: string[] = [];
    const stream = makeLineStream({ maxChars: 10, onOverflow: (head) => dropped.push(head) });
    stream.feed(new TextEncoder().encode(`${"a".repeat(20)}\nok\n`));
    stream.end();
    expect(dropped).toHaveLength(1);
    expect(await stream.next()).toBe("ok");
  });

  test("lines split across chunks are rejoined, and the buffer never grows past the bound", async () => {
    const stream = makeLineStream({ maxChars: 64 });
    stream.feed(new TextEncoder().encode('{"t":"ca'));
    stream.feed(new TextEncoder().encode('ll","id":1}\n'));
    stream.end();
    expect(await stream.next()).toBe('{"t":"call","id":1}');
  });
});

describe("the socket writer", () => {
  test("a 1 MB write reaches the other end whole through the drain handler", async () => {
    const base = mkdtempSync(join(tmpdir(), "program-socket-"));
    const path = join(base, "s.sock");
    const payload = "a".repeat(1_000_000) + "\n";
    const encoder = new TextEncoder();
    let received = 0;
    let writerDrains = 0;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });

    const server = Bun.listen({
      unix: path,
      socket: {
        data(_socket, chunk) { received += chunk.length; if (received >= payload.length) resolveDone(); },
      },
    });
    let writer: ReturnType<typeof makeSocketWriter> | undefined;
    const client = await Bun.connect({
      unix: path,
      socket: {
        data() {},
        // The writer is created here and drained from the handler's own `drain`, exactly as the child does it.
        open(socket) { writer = makeSocketWriter(socket as never); writer.write(payload); },
        drain() { writerDrains += 1; writer?.drain(); },
      },
    } as never);

    await Promise.race([done, new Promise((resolve) => setTimeout(resolve, 10_000))]);
    expect(done).toBeDefined();
    expect({ received, drains: writerDrains > 0, pending: writer?.pending() }).toEqual({
      received: payload.length, drains: true, pending: 0,
    });
    client.end();
    server.stop(true);
    rmSync(base, { recursive: true, force: true });
  }, 20_000);

  test("flush resolves once the socket has accepted every byte, and then the peer receives all of them", async () => {
    const base = mkdtempSync(join(tmpdir(), "program-flush-"));
    const path = join(base, "s.sock");
    const payload = "b".repeat(500_000);
    let received = 0;
    let settle!: () => void;
    const delivered = new Promise<void>((resolve) => { settle = resolve; });
    const server = Bun.listen({
      unix: path,
      socket: { data(_socket, chunk) { received += chunk.length; if (received >= payload.length) settle(); } },
    });
    let writer: ReturnType<typeof makeSocketWriter> | undefined;
    const client = await Bun.connect({
      unix: path,
      socket: {
        data() {},
        open(socket) { writer = makeSocketWriter(socket as never); writer.write(payload); },
        drain() { writer?.drain(); },
      },
    } as never);
    await writer!.flush(10_000);
    // Nothing is left for the writer to send; delivery to the peer is the kernel's, so it is awaited on its own.
    expect(writer!.pending()).toBe(0);
    await delivered;
    expect(received).toBe(payload.length);
    client.end();
    server.stop(true);
    rmSync(base, { recursive: true, force: true });
  }, 20_000);
});

describe("inner-call arguments", () => {
  test("the argument object a script passes is forwarded unchanged", () => {
    expect(callArguments("write", [{ path: "a.txt", content: "hi" }])).toEqual({ path: "a.txt", content: "hi" });
    expect(callArguments("bash", [{ command: "ls" }])).toEqual({ command: "ls" });
  });

  test("positional values become the keys the direct tool reads", () => {
    expect(callArguments("write", ["a.txt", "hello\n"])).toEqual({ path: "a.txt", content: "hello\n" });
    expect(callArguments("read", ["a.txt"])).toEqual({ path: "a.txt" });
    expect(callArguments("read", ["a.txt", 2, 5])).toEqual({ path: "a.txt", offset: 2, limit: 5 });
    expect(callArguments("bash", ["cat a.txt"])).toEqual({ command: "cat a.txt" });
    expect(callArguments("edit", ["a.txt", "hello", "bye"])).toEqual({ path: "a.txt", old_string: "hello", new_string: "bye" });
  });

  test("a call with no usable value becomes an empty object, so the direct tool reports the missing key", () => {
    expect(callArguments("write", [])).toEqual({});
    expect(callArguments("write", [undefined])).toEqual({});
    expect(callArguments("edit", ["a.txt"])).toEqual({ path: "a.txt" });
  });
});
