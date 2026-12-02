/**
 * rfcclub/anima#730: the one place a re-review notice leaves the host. The reviewer's mesh ID is the target, the
 * text is the message, and the send goes through the presence of the reviewer's agent — never through a module in
 * `src/work`, which stays mesh-free.
 */

import { describe, expect, test } from "bun:test";
import { meshRereviewNotify } from "../../src/work/rereview-notify";

const REVIEWERS = [
  { agent: "cleo", meshId: "cleo-anima-1@host-1", login: "cleo-gotako[bot]" },
  { agent: "pia", meshId: "pia-anima-1@host-1", login: "pia-gotako[bot]" },
];

describe("mesh re-review notices", () => {
  test("a reviewer's mesh ID is sent from that reviewer's own agent", async () => {
    const sent: Array<{ agent: string; target: string; content: string }> = [];
    const notify = meshRereviewNotify({
      presence: {
        send: async (agent, input) => { sent.push({ agent, ...input }); return { status: 200 }; },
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
        send: async (agent, input) => { sent.push(`${agent}>${input.target}`); return { status: 200 }; },
      },
      reviewers: REVIEWERS,
      ownerMeshId: "owner-anima-1@host-1",
      from: "bruno",
    })!;
    await notify({ target: "owner-anima-1@host-1", text: "nobody claimed it" });
    expect(sent).toEqual(["bruno>owner-anima-1@host-1"]);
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
