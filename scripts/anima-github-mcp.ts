#!/usr/bin/env bun
/**
 * Starts the anima_github MCP server on stdio for an external harness.
 *   ANIMA_GITHUB_AGENT          agent name with a registered GitHub App (required)
 *   ANIMA_GITHUB_ALLOWED_ROOTS  directories `push` may run from, separated by the platform path delimiter (optional)
 */
import { delimiter } from "node:path";
import { createGithubMcp, serveLines } from "../src/tools/github-mcp";

const agent = process.env.ANIMA_GITHUB_AGENT ?? "";
if (!agent) {
  console.error("anima-github-mcp: ANIMA_GITHUB_AGENT is not set");
  process.exit(2);
}
const allowedRoots = (process.env.ANIMA_GITHUB_ALLOWED_ROOTS ?? "").split(delimiter).filter(Boolean);

let server;
try {
  server = createGithubMcp({ agent, allowedRoots });
} catch (error) {
  console.error(`anima-github-mcp: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(2);
}
await serveLines(server, process.stdin as unknown as AsyncIterable<Uint8Array>, (line) => process.stdout.write(`${line}\n`));
