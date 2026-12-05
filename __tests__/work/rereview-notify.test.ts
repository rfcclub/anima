/**
 * rfcclub/anima#730: the one place a re-review notice leaves the host. The reviewer's mesh ID is the target, the
 * text is the message, and the send goes through the presence of the reviewer's agent — never through a module in
 * `src/work`, which stays mesh-free.
 */

import { describe, expect, test } from "bun:test";
import { meshRereviewNotify } from "../../src/work/rereview-notify";
import { rereviewMessageId, rereviewNoticeKey } from "../../src/work/rereview";

const REVIEWERS = [
  { agent: "cleo", meshId: "cleo-anima-1@host-1", login: "cleo-gotako[bot]" },
  { agent: "pia", meshId: "pia-anima-1@host-1", login: "pia-gotako[bot]" },
];

describe("mesh re-review notices", () => {
  test("a reviewer's mesh ID is sent from that reviewer's own agent", async () => {
    const sent: Array<{ agent: string; target: string; content: string }> = [];
    const notify = meshRereviewNotify({
      presence: {
        send: async (agent, input) => {
          sent.push({ agent, ...input });
          return { status: 200, body: { results: { [input.target]: { status: "accepted" } } } };
        },
      },
      reviewers: REVIEWERS,
    })!;
    await notify({ target: "pia-anima-1@host-1", text: "hello" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.agent).toBe("pia");
    expect(sent[0]!.target).toBe("pia-anima-1@host-1");
    expect(sent[0]!.content).toBe("hello");
  });

  test("the configured owner is a valid target", async () => {
    const sent: string[] = [];
    const notify = meshRereviewNotify({
      presence: {
        meshId: () => null,
        inbox: () => null,
        send: async (agent, input) => {
          sent.push(`${agent}>${input.target}`);
          return { status: 200, body: { results: { [input.target]: { status: "accepted" } } } };
        },
      },
      reviewers: REVIEWERS,
      ownerMeshId: "owner-anima-1@host-1",
      from: "bruno",
    })!;
    await notify({ target: "owner-anima-1@host-1", text: "nobody claimed it" });
    expect(sent).toEqual(["bruno>owner-anima-1@host-1"]);
  });

  test("a retry of the same notice reuses its message ID", async () => {
    const ids: Array<string | undefined> = [];
    const notify = meshRereviewNotify({
      presence: {
        send: async (_agent, input) => {
          ids.push(input.messageId);
          // The first attempt is refused by the gateway; the retry must carry the same ID and be accepted.
          return ids.length === 1
            ? { status: 503 }
            : { status: 200, body: { results: { [input.target]: { status: "accepted" } } } };
        },
      },
      reviewers: REVIEWERS,
    })!;
    const first = notify({ target: "cleo-anima-1@host-1", text: "hello", messageId: "rereview:k1" });
    await expect(first).rejects.toThrow();
    await notify({ target: "cleo-anima-1@host-1", text: "hello", messageId: "rereview:k1" });
    expect(ids).toEqual(["rereview:k1", "rereview:k1"]);
  });

  test("a stable ID per durable notice key", () => {
    const a = rereviewNoticeKey({ repo: "rfcclub/anima", number: 12, head: "A".repeat(40), kind: "review", login: "Cleo-gotako[bot]" });
    const b = rereviewNoticeKey({ repo: "rfcclub/anima", number: 12, head: "A".repeat(40), kind: "review", login: "cleo-gotako[bot]" });
    const c = rereviewNoticeKey({ repo: "rfcclub/anima", number: 12, head: "B".repeat(40), kind: "review", login: "cleo-gotako[bot]" });
    expect(rereviewMessageId(a)).toBe(rereviewMessageId(b));
    expect(rereviewMessageId(a)).not.toBe(rereviewMessageId(c));
  });

  test("a target the pool does not know is refused instead of guessed", async () => {
    const notify = meshRereviewNotify({
      presence: { send: async () => ({ status: 200 }) },
      reviewers: REVIEWERS,
    })!;
    await expect(notify({ target: "stranger@host-1", text: "hi" })).rejects.toThrow();
  });

  test("a send that the mesh did not accept is an error, so it is logged as unsent", async () => {
    const notify = meshRereviewNotify({
      presence: { send: async () => ({ status: 503 }) },
      reviewers: REVIEWERS,
    })!;
    await expect(notify({ target: "cleo-anima-1@host-1", text: "hi" })).rejects.toThrow();
  });

  test("without a presence that can send there is no notify port at all", () => {
    expect(meshRereviewNotify({ presence: null, reviewers: REVIEWERS })).toBeUndefined();
    expect(meshRereviewNotify({ presence: { meshId: () => null, inbox: () => null }, reviewers: REVIEWERS })).toBeUndefined();
  });
});

describe("a notice is delivered only when that target accepted it (rfcclub/anima#747)", () => {
  test("a 200 whose result for this target is `accepted` is delivered", async () => {
    const notify = meshRereviewNotify({
      presence: {
        send: async () => ({
          status: 200,
          body: { results: { "cleo-anima-1@host-1": { status: "accepted", conversationId: "c1" } } },
        }),
      },
      reviewers: REVIEWERS,
    })!;
    await expect(notify({ target: "cleo-anima-1@host-1", text: "hi" })).resolves.toBeUndefined();
  });

  test("a 200 whose result for this target is `unavailable` is unsent, so it is retried", async () => {
    // The mesh gateway answers 200 for the request as a whole; this reviewer was never told. Marking it sent would
    // drop the notice forever, which is the bug (#747).
    const notify = meshRereviewNotify({
      presence: {
        send: async () => ({
          status: 200,
          body: { results: { "cleo-anima-1@host-1": { status: "unavailable" } } },
        }),
      },
      reviewers: REVIEWERS,
    })!;
    await expect(notify({ target: "cleo-anima-1@host-1", text: "hi" })).rejects.toThrow(/unavailable|not accepted/i);
  });

  test("a 200 that names no result for this target is unsent rather than assumed delivered", async () => {
    const notify = meshRereviewNotify({
      presence: { send: async () => ({ status: 200, body: { results: {} } }) },
      reviewers: REVIEWERS,
    })!;
    await expect(notify({ target: "cleo-anima-1@host-1", text: "hi" })).rejects.toThrow(/no result|not accepted/i);
  });

  test("a 200 without any body is unsent: the target's outcome cannot be proven", async () => {
    const notify = meshRereviewNotify({
      presence: { send: async () => ({ status: 200 }) },
      reviewers: REVIEWERS,
    })!;
    await expect(notify({ target: "cleo-anima-1@host-1", text: "hi" })).rejects.toThrow(/not accepted/i);
  });
});
