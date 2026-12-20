/**
 * The scheduled lane report stays on this machine (rfcclub/anima#715): the report is local work telemetry, so the
 * recipient an operator configured must resolve to the same machine as the lane's own worker. A syntactically valid
 * mesh ID on another machine — which the config validator accepts — is refused at the send and the report stays on
 * the local log.
 */

import { describe, expect, test } from "bun:test";
import { isLocalReportRecipient } from "../../src/mesh-jobs/start";

describe("isLocalReportRecipient", () => {
  test("an owner enrolled on the lane's own machine may receive the report", () => {
    expect(isLocalReportRecipient("owner-anima-1a2b@castle", "finn-anima-9x8y@castle")).toBe(true);
  });

  test("an owner on another machine is refused, however valid its mesh ID", () => {
    expect(isLocalReportRecipient("owner-anima-1a2b@elsewhere", "finn-anima-9x8y@castle")).toBe(false);
  });

  test("an unreadable local identity refuses every recipient: local-only is not a guess", () => {
    expect(isLocalReportRecipient("owner-anima-1a2b@castle", null)).toBe(false);
  });

  test("a value without a machine part is never treated as local", () => {
    expect(isLocalReportRecipient("owner-anima-1a2b@", "finn-anima-9x8y@castle")).toBe(false);
    expect(isLocalReportRecipient("owner-anima-1a2b@castle", "finn-anima-9x8y")).toBe(false);
    expect(isLocalReportRecipient("owner-anima-1a2b@castle", "@castle")).toBe(false);
  });
});
