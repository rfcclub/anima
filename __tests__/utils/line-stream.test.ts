/**
 * Newline framing for the `exec` tool's host/guest channel (rfcclub/anima#273). The reader is the host's only view of
 * a child's channel, so its bounds matter: a line is delivered whole, an over-long line is dropped instead of buffered,
 * and a dropped line never leaves a later line glued to its tail.
 */

import { describe, expect, test } from "bun:test";
import { makeLineStream } from "../../src/utils/line-stream";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("a bounded line reader", () => {
  test("delivers whole lines, including a final unterminated one", async () => {
    const lines = makeLineStream({ maxChars: 100 });
    lines.feed(bytes("one\ntwo\nthr"));
    lines.feed(bytes("ee"));
    lines.end();
    expect(await lines.next()).toBe("one");
    expect(await lines.next()).toBe("two");
    expect(await lines.next()).toBe("three");
    expect(await lines.next()).toBeNull();
  });

  test("resolves a wait when a line arrives, and null when the stream ends empty", async () => {
    const lines = makeLineStream({ maxChars: 100 });
    const waiting = lines.next();
    lines.feed(bytes("late\n"));
    expect(await waiting).toBe("late");
    const closed = lines.next();
    lines.end();
    expect(await closed).toBeNull();
  });

  test("drops an over-long line with its head and resumes at the next newline", async () => {
    const seen: string[] = [];
    const lines = makeLineStream({ maxChars: 10, onOverflow: (head) => seen.push(head) });
    // Over-long and terminated: reported once with its head, and never delivered as a line.
    lines.feed(bytes(`${"x".repeat(20)}\nnext\n`));
    expect(seen).toEqual(["x".repeat(20)]);
    expect(await lines.next()).toBe("next");
  });

  test("drops an over-long line that has no newline yet, and its tail does not join the next line", async () => {
    const seen: string[] = [];
    const lines = makeLineStream({ maxChars: 8, onOverflow: (head) => seen.push(head) });
    lines.feed(bytes("y".repeat(30)));
    expect(seen).toHaveLength(1);
    // The rest of the same line arrives in a later chunk; the newline ends the drop, not a new line.
    lines.feed(bytes(`${"y".repeat(30)}\nafter\n`));
    expect(await lines.next()).toBe("after");
    expect(seen).toHaveLength(1);
  });

  test("an over-long final line with no newline is reported and never delivered", async () => {
    const seen: string[] = [];
    const lines = makeLineStream({ maxChars: 4, onOverflow: (head) => seen.push(head) });
    lines.feed(bytes("toolong"));
    lines.end();
    expect(seen).toHaveLength(1);
    expect(await lines.next()).toBeNull();
  });
});
