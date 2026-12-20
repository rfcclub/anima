/**
 * The scheduled lane report (rfcclub/anima#715): the same windowed report the CLI and the API serve, sent to the
 * owner once a day.
 *
 * Delivery is injected — the caller supplies how a note reaches the owner — so this module holds no transport and
 * can be tested without one. The gate is the fleet's wall-clock one (`fireDailyIfDue`): state lives on disk keyed by
 * calendar date, so a restart or a redeploy does not re-send the report or skip its slot. The report itself is read
 * from the local work database only, and the caller's `send` keeps it on this machine (the scheduled sender refuses a
 * recipient enrolled elsewhere and logs the report instead): it is the lane's own telemetry, never a remote disclosure.
 *
 * Nothing here records: a missing database is an empty report, and any failure is logged and never thrown into the
 * runtime that scheduled it.
 */

import { type ConsumerLog } from "../mesh-jobs/consumer";
import { fireDailyIfDue } from "../continuity/wall-clock-schedule";
import { formatLaneReport, readLaneReport } from "./telemetry";

export interface LaneReportJobDeps {
  /** The local work database the report is read from. */
  dbPath: string;
  /** Disk marker of the last day it fired; one per lane. */
  markerPath: string;
  /** Delivers the formatted report to the owner; resolves false when the report was kept local and nothing was sent. A throw is logged and the slot is not retried that day. */
  send: (text: string) => Promise<boolean | void>;
  /** Local hour the report goes out; defaults to 09:00. */
  hour?: number;
  /** The window the report covers; the whole record when omitted. */
  range?: { since?: string; until?: string };
  now?: Date;
  log?: ConsumerLog;
}

/**
 * Sends the lane report when the daily slot is due. Returns true when a report went out, false when the slot was not
 * due or delivery failed. Never throws.
 */
export async function runLaneReportIfDue(deps: LaneReportJobDeps): Promise<boolean> {
  const log: ConsumerLog = deps.log ?? (() => {});
  try {
    if (!(await fireDailyIfDue(deps.markerPath, deps.hour ?? 9, deps.now))) return false;
    const report = readLaneReport(deps.dbPath, deps.range ?? {});
    if ((await deps.send(formatLaneReport(report))) === false) return false;
    log("info", "work lane report sent to the owner", {
      sessions: report.perAdapter.reduce((sum, row) => sum + row.sessions, 0),
    });
    return true;
  } catch (error) {
    log("error", "work lane report could not be sent", { error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}
