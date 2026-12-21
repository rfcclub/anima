/**
 * Work-loop quality report (#638). Read-only.
 *
 * Usage: bun scripts/work-quality-report.ts [--days 14] [--repo rfcclub/anima] [--db <work.db>]
 *          [--author app/finn-gotako ...] [--json]
 * Exit code is 1 when the work.db or GitHub part is unknown.
 */
import { resolveWorkDbPath } from "../src/work/store";
import { buildReport, defaultGh, renderText } from "../src/work/quality-report";

const a = process.argv.slice(2);
const flag = (n: string) => (a.indexOf(n) >= 0 ? a[a.indexOf(n) + 1] : undefined);
const authors = a.flatMap((x, i) => (x === "--author" && a[i + 1] ? [a[i + 1]!] : []));
const days = Number(flag("--days") ?? 14);
if (!Number.isFinite(days) || days <= 0) {
  console.error("usage: bun scripts/work-quality-report.ts [--days N] [--repo owner/name] [--db path] [--author login] [--json]");
  process.exit(2);
}
const report = await buildReport({
  dbPath: flag("--db") ?? resolveWorkDbPath(),
  repo: flag("--repo") ?? "rfcclub/anima",
  days,
  authors: authors.length ? authors : ["app/finn-gotako"],
  gh: defaultGh,
});
console.log(a.includes("--json") ? JSON.stringify(report, null, 2) : renderText(report));
process.exit(report.works.status === "ok" && report.github.status === "ok" ? 0 : 1);
