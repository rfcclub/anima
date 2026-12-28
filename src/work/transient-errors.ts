/**
 * The positive-match list of texts that indicate a transport-level failure of a GitHub read (rfcclub/anima#426).
 * Only these are retried as transient remote reads; an unrecognised error is a verdict on the work, not an outage.
 * A permanent condition that happens to match one of these strings is retried a bounded number of times and then
 * reported, so it can never loop forever.
 */
const TRANSIENT_ERROR_PATTERNS = [
  // A failed connection to any host: gh words this with the API base it was pointed at, so a GHES host must match too.
  /error connecting to \S/i,
  /getaddrinfo/i,
  /ENOTFOUND/i,
  /EAI_AGAIN/i,
  /ECONNREFUSED/i,
  /ECONNRESET/i,
  /ETIMEDOUT/i,
  /ENETUNREACH/i,
  /socket hang up/i,
  // A connection the peer or the path tore down mid-read: `read tcp ...: read: connection reset by peer`,
  // `connect: no route to host`, `i/o timeout`.
  /connection reset by peer/i,
  /no route to host/i,
  /i\/o timeout/i,
  // A body cut short, as gh reports a truncated or reset response (`unexpected end of JSON input`, `unexpected EOF`).
  /unexpected end of JSON input/i,
  /unexpected EOF/i,
  // A deadline kill, worded either by the gh runner (`gh pr view timed out after 60000ms`) or by a transport.
  /timed out(?: after \d+\s*ms)?/i,
  // A gh killed by SIGTERM: 143 is the death a deadline produces, worded as an exit when the text is all we have.
  /exited 143\b/i,
  // A GitHub 5xx, as gh prints it (`gh: Server Error (HTTP 502)`).
  /HTTP 50\d/i,
  /gh: Server Error/i,
  // GitHub's rate limit answer, which is a 403 but an outage in practice: the same call succeeds after the window.
  /API rate limit exceeded/i,
  /secondary rate limit/i,
];

/** True when the failure text names a transport-level outage rather than a verdict on the work. */
export function isTransientRemoteError(text: string): boolean {
  return TRANSIENT_ERROR_PATTERNS.some((re) => re.test(text));
}
