/**
 * The one-shot close of a headless review session (rfcclub/anima#679 review): the SIGTERM path and the normal exit
 * path both call it, and a throwing `endSession` must neither repeat the close nor replace an error already in flight.
 */
export function createReviewSessionCloser(input: {
  enabled: boolean;
  onError?: (error: unknown) => void;
  close: () => void;
}): { close: () => void; closed: () => boolean } {
  let closed = false;
  return {
    closed: () => closed,
    close() {
      if (!input.enabled || closed) return;
      // Marked before the close runs: a throw from `endSession` still means this session's close was attempted, so the
      // exit path must not try again (a second attempt would throw in turn and mask the first error).
      closed = true;
      try {
        input.close();
      } catch (error) {
        input.onError?.(error);
      }
    },
  };
}
