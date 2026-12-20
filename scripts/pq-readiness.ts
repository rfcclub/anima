#!/usr/bin/env bun
/**
 * Offline post-quantum readiness runner (anima #771).
 *
 * Prints the readiness report for the runtime it is executed by. No network, no credentials, no
 * writes outside stdout: run it under Bun and under Node to compare the two platforms.
 *
 *   bun scripts/pq-readiness.ts            # Bun runtime (no FIPS 204 in BoringSSL today)
 *   bun scripts/pq-readiness.ts --json     # machine-readable report
 *
 * To judge a Node runtime (OpenSSL 3.5+ provides ML-DSA), bundle this runner for the node target
 * and execute the bundle, because the modules use extensionless imports:
 *
 *   bun build scripts/pq-readiness.ts --outfile "$TMPDIR/pq-readiness.mjs" --target node --format esm
 *   node "$TMPDIR/pq-readiness.mjs"
 *
 * The verdict is the report's own: INCONCLUSIVE when this runtime has no ML-DSA, never PASS.
 */

import { renderReadiness, runReadiness } from "../src/experiments/pq/readiness";

const args = new Set(process.argv.slice(2));
const report = runReadiness({ samples: Number(process.env.ANIMA_PQ_SAMPLES ?? 64) || 64 });

if (args.has("--json")) {
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
} else {
  process.stdout.write(renderReadiness(report));
}
process.exitCode = report.verdict === "FAIL" ? 1 : 0;
