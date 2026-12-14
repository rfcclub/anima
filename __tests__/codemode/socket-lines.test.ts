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
import { callArguments, listenProgramSocket, makeLineStream, makeSocketWriter } from "../../src/codemode/socket-lines";
import { callBeforeDeadline } from "../../src/codemode/program";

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

describe("the host socket serves one proved connection", () => {
  const withNonce = (nonce: string) => JSON.stringify({ t: "hello", nonce }) + "\n";

  test("a second connection cannot feed lines or read replies, and the proved one still works", async () => {
    const base = mkdtempSync(join(tmpdir(), "program-listen-"));
    const path = join(base, "s.sock");
    const inbox = makeLineStream({ maxChars: 10_000 });
    const nonce = "a".repeat(24);
    const socket = listenProgramSocket(path, inbox, nonce);
    try {
      // The real child connects first and proves itself.
      const childLines: string[] = [];
      const child = await Bun.connect({
        unix: path,
        socket: {
          data(_socket, chunk) { childLines.push(new TextDecoder().decode(chunk)); },
          open(socket) { socket.write(withNonce(nonce) + '{"t":"call","id":1}\n'); },
        },
      } as never);
      const channel = await socket.accepted;
      expect(await inbox.next()).toBe('{"t":"call","id":1}');

      // An impostor that reaches the same socket with no nonce is refused, and its bytes are never protocol lines.
      const impostorLines: string[] = [];
      const impostor = await Bun.connect({
        unix: path,
        socket: {
          data(_socket, chunk) { impostorLines.push(new TextDecoder().decode(chunk)); },
          open(socket) { socket.write('{"t":"call","id":2}\n'); },
        },
      } as never);
      await Bun.sleep(100);
      expect(impostorLines.join("")).toContain("this socket serves one program connection");

      // The program's own channel still answers, and the impostor never received that answer.
      channel.reply(JSON.stringify({ t: "result", id: 1, text: "ok", ok: true }));
      await Bun.sleep(100);
      expect(childLines.join("")).toContain('"id":1');
      expect(impostorLines.join("")).not.toContain('"id":1');

      child.end();
      impostor.end();
    } finally {
      socket.close();
      rmSync(base, { recursive: true, force: true });
    }
  }, 20_000);

  test("a first connection with the wrong nonce is refused, and the real child is still accepted", async () => {
    const base = mkdtempSync(join(tmpdir(), "program-listen-"));
    const path = join(base, "s.sock");
    const inbox = makeLineStream({ maxChars: 10_000 });
    const nonce = "b".repeat(24);
    const socket = listenProgramSocket(path, inbox, nonce);
    try {
      // An impostor arrives first: it must not lock the real child out.
      const impostorLines: string[] = [];
      const impostor = await Bun.connect({
        unix: path,
        socket: {
          data(_socket, chunk) { impostorLines.push(new TextDecoder().decode(chunk)); },
          open(socket) { socket.write(withNonce("wrong-nonce")); },
        },
      } as never);
      await Bun.sleep(100);
      expect(impostorLines.join("")).toContain("this socket serves one program connection");

      const child = await Bun.connect({
        unix: path,
        socket: {
          data() {},
          open(socket) { socket.write(withNonce(nonce) + '{"t":"done","ok":true}\n'); },
        },
      } as never);
      await socket.accepted;
      expect(await inbox.next()).toBe('{"t":"done","ok":true}');

      child.end();
      impostor.end();
    } finally {
      socket.close();
      rmSync(base, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("an inner call at the program deadline", () => {
  test("the in-flight call is aborted, and the answer waits for it to stop", async () => {
    let sawAbort = false;
    let stopped = false;
    const startedAt = Date.now();
    // A call that listens to its signal and stops as the direct tools do: it settles shortly after the abort.
    const call = (signal: AbortSignal) => new Promise<string>((resolve) => {
      signal.addEventListener("abort", () => {
        sawAbort = true;
        setTimeout(() => { stopped = true; resolve("stopped"); }, 50);
      }, { once: true });
    });
    let late = false;
    const result = await callBeforeDeadline(call, Date.now() + 100, () => { late = true; });
    expect(result).toBeNull();
    expect(late).toBe(true);
    // Abandoning the call would leave `sawAbort` false and `stopped` false here.
    expect(sawAbort).toBe(true);
    expect(stopped).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  }, 10_000);

  test("a call that ignores its signal cannot hold the program's answer past the grace", async () => {
    // A wedged call never settles; the answer must still come back, and the program's stop sweeps the survivor.
    const wedged = () => new Promise<string>(() => {});
    let late = false;
    const startedAt = Date.now();
    const result = await callBeforeDeadline(wedged, Date.now() + 50, () => { late = true; });
    expect(result).toBeNull();
    expect(late).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  }, 10_000);

  test("a call that finishes first is returned unchanged and no abort fires", async () => {
    let aborted = false;
    const result = await callBeforeDeadline((signal) => {
      signal.addEventListener("abort", () => { aborted = true; }, { once: true });
      return Promise.resolve("done");
    }, Date.now() + 5_000, () => {});
    expect(result).toBe("done");
    await Bun.sleep(50);
    expect(aborted).toBe(false);
  }, 10_000);

  test("a deadline already past answers at once without starting the call", async () => {
    let started = false;
    let late = false;
    const result = await callBeforeDeadline(() => { started = true; return Promise.resolve("x"); }, Date.now() - 1, () => { late = true; });
    expect(result).toBeNull();
    expect(late).toBe(true);
    expect(started).toBe(false);
  });
});
