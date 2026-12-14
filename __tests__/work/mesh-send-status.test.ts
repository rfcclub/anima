import { test, expect } from "bun:test";
import { meshSendTargetStatus } from "../../src/work/production";

test("an HTTP 200 whose per-target result is unavailable is not a delivery", () => {
  const reply = { status: 200, body: { results: { "cleo-anima-1@mac": { status: "unavailable" } } } };
  expect(meshSendTargetStatus(reply, "cleo-anima-1@mac")).toBe("unavailable");
});

test("only an explicit accepted for this target counts; a missing result is unknown", () => {
  expect(meshSendTargetStatus({ status: 200, body: { results: { "cleo-anima-1@mac": { status: "accepted", conversationId: "c" } } } }, "cleo-anima-1@mac")).toBe("accepted");
  expect(meshSendTargetStatus({ status: 200, body: { results: {} } }, "cleo-anima-1@mac")).toBeNull();
  expect(meshSendTargetStatus({ status: 200, body: {} }, "cleo-anima-1@mac")).toBeNull();
  // The gateway keys results by the lowercased target.
  expect(meshSendTargetStatus({ status: 200, body: { results: { "cleo-anima-1@mac": { status: "accepted" } } } }, "Cleo-Anima-1@mac")).toBe("accepted");
});

test("a result key in any case matches the target in any case (rfcclub/anima#734 review)", () => {
  // The key keeps a mixed case the caller did not use: neither the exact nor the lowercased lookup finds it.
  const reply = { status: 200, body: { results: { "Cleo-Anima-1@mac": { status: "accepted" } } } };
  expect(meshSendTargetStatus(reply, "cleo-anima-1@MAC")).toBe("accepted");
});
