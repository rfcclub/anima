#!/usr/bin/env bun
/**
 * Starts the anima_github MCP server on stdio for an external harness.
 *   ANIMA_GITHUB_AGENT          agent name with a registered GitHub App (required)
 *   ANIMA_GITHUB_ALLOW          comma-separated opt-in actions to offer: push, approve_intent (optional; default none)
 *   ANIMA_GITHUB_ALLOWED_ROOTS  directories `push` may run from, separated by the platform path delimiter (needed for push)
 */
import { delimiter, isAbsolute } from "node:path";
import { createGithubMcp, OPT_IN_ACTIONS, serveLines, type OptInAction } from "../src/tools/github-mcp";

const agent = process.env.ANIMA_GITHUB_AGENT ?? "";
if (!agent) {
  console.error("anima-github-mcp: ANIMA_GITHUB_AGENT is not set");
  process.exit(2);
}
const allow = (process.env.ANIMA_GITHUB_ALLOW ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const unknown = allow.filter((a) => !(OPT_IN_ACTIONS as readonly string[]).includes(a));
if (unknown.length) {
  console.error(`anima-github-mcp: unknown ANIMA_GITHUB_ALLOW entries: ${unknown.join(", ")}`);
  process.exit(2);
}
const allowedRoots = (process.env.ANIMA_GITHUB_ALLOWED_ROOTS ?? "").split(delimiter).filter(Boolean);
const relative = allowedRoots.filter((r) => !isAbsolute(r));
if (relative.length) {
  console.error(`anima-github-mcp: ANIMA_GITHUB_ALLOWED_ROOTS entries must be absolute paths: ${relative.join(", ")}`);
  process.exit(2);
}

let server;
try {
  server = createGithubMcp({ agent, allow: allow as OptInAction[], allowedRoots });
} catch (error) {
  console.error(`anima-github-mcp: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(2);
}
await serveLines(server, process.stdin as unknown as AsyncIterable<Uint8Array>, (line) => process.stdout.write(`${line}\n`));
