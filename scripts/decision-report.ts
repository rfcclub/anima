/**
 * Decision Report CLI (pilot #744)
 *
 * Reads the existing garden JSONL event log and prints the decision records with
 * their linked outcomes, so an operator needs no bespoke viewer.
 *
 * Usage:
 *   bun scripts/decision-report.ts                        # default garden event log
 *   bun scripts/decision-report.ts --path <events.jsonl>  # explicit log
 *   bun scripts/decision-report.ts --project anima        # filter by project
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildDecisionReport, renderDecisionReport } from "../src/garden/decision-record";
import { JsonlGardenEventStore } from "../src/garden/event-store";

const args = process.argv.slice(2);
const pathFlag = args.indexOf("--path");
const projectFlag = args.indexOf("--project");
const roomsDir = process.env.ANIMA_ROOMS_DIR ?? join(homedir(), ".anima", "rooms");
const eventPath = pathFlag >= 0 ? args[pathFlag + 1] : join(roomsDir, "_shared", "garden", "events.jsonl");
const project = projectFlag >= 0 ? args[projectFlag + 1] : undefined;

if (!eventPath) {
  console.error("usage: bun scripts/decision-report.ts [--path <events.jsonl>] [--project <name>]");
  process.exit(2);
}
if (!existsSync(eventPath)) {
  console.error(`no garden event log at ${eventPath}`);
  process.exit(1);
}

const store = new JsonlGardenEventStore(eventPath);
const events = await store.readAll(project ? { project } : {});
console.log(`# Decision Report — ${eventPath}${project ? ` (project ${project})` : ""}\n`);
console.log(renderDecisionReport(buildDecisionReport(events)));
