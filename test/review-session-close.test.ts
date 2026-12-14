import { expect, test } from "bun:test";
import { createReviewSessionCloser } from "../src/session/review-session-close";

test("a throwing close is attempted once and reported, never repeated (rfcclub/anima#679 review)", () => {
  let calls = 0;
  const errors: unknown[] = [];
  const closer = createReviewSessionCloser({
    enabled: true,
    onError: (error) => errors.push(error),
    close: () => { calls += 1; throw new Error("endSession failed"); },
  });
  closer.close();
  closer.close(); // the exit path after the failing close
  expect(calls).toBe(1);
  expect(errors).toHaveLength(1);
  expect(closer.closed()).toBe(true);
});

test("close does nothing when disabled and reports closed exactly once when it succeeds", () => {
  let calls = 0;
  const disabled = createReviewSessionCloser({ enabled: false, close: () => { calls += 1; } });
  disabled.close();
  expect(calls).toBe(0);
  const enabled = createReviewSessionCloser({ enabled: true, close: () => { calls += 1; } });
  enabled.close();
  enabled.close();
  expect(calls).toBe(1);
});
