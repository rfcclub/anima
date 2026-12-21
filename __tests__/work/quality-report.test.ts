import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildReport, median, namesPr, renderText, type GhRunner } from "../../src/work/quality-report";

const now = new Date("2026-11-15T12:00:00Z");

function makeDb(): string {
  const path = join(mkdtempSync(join(tmpdir(), "wq-")), "work.db");
  const db = new Database(path);
  db.run("CREATE TABLE works (work_id TEXT, state TEXT, blocked_reason TEXT, sessions_used INT, exec_ms_used INT, pr_number INT, updated_at TEXT)");
  const ins = (id: string, s: string, r: string | null, ses: number, ms: number, pr: number | null) =>
    db.run("INSERT INTO works VALUES (?,?,?,?,?,?,?)", [id, s, r, ses, ms, pr, "2026-11-10T00:00:00Z"]);
  ins("a", "accepted", null, 1, 100, 10);
  ins("b", "accepted", null, 3, 300, 11);
  ins("c", "blocked", "budget", 2, 5, null);
  ins("d", "blocked", "budget", 2, 5, null);
  ins("e", "blocked", null, 2, 5, null);
  db.run("INSERT INTO works VALUES ('old','accepted',NULL,9,9,NULL,'2026-01-01T00:00:00Z')");
  db.close();
  return path;
}

const pr = (number: number, title: string, body = "", author = "app/finn-gotako") => ({
  number, title, body, author: { login: author }, mergedAt: "2026-11-12T00:00:00Z", url: `https://github.com/o/r/pull/${number}`,
});

const gh: GhRunner = async (args) => {
  if (args[0] === "pr") return [pr(10, "Add x"), pr(11, "Add y"), pr(12, "Revert \"Add x\"", "Reverts #10", "human"), pr(13, "Revert docs typo", "unrelated")];
  if (args[1]?.endsWith("/10/reviews")) return [{ state: "CHANGES_REQUESTED" }, { state: "COMMENTED" }, { state: "CHANGES_REQUESTED" }];
  return [];
};

test("counts states, blocked reasons and medians within the period", async () => {
  const r = await buildReport({ dbPath: makeDb(), repo: "o/r", days: 14, now, authors: ["app/finn-gotako"], gh });
  expect(r.works.byState).toEqual({ accepted: 2, blocked: 3 });
  expect(r.works.blockedReasons).toEqual([{ reason: "budget", count: 2 }, { reason: "unknown", count: 1 }]);
  expect(r.works.medianSessionsAccepted).toBe(2);
});

test("revert PR naming the PR counts; similar title without relation does not", async () => {
  const r = await buildReport({ dbPath: makeDb(), repo: "o/r", days: 14, now, authors: ["app/finn-gotako"], gh });
  const p = r.github.mergedPrs!;
  expect(p.find((x) => x.number === 10)).toMatchObject({ reverted: true, revertedBy: [12], reviewRounds: 2 });
  expect(p.find((x) => x.number === 11)?.reverted).toBe(false);
});

test("GitHub failure keeps the work.db part and marks GitHub unknown", async () => {
  const bad: GhRunner = async () => { throw new Error("network down"); };
  const r = await buildReport({ dbPath: makeDb(), repo: "o/r", days: 14, now, authors: [], gh: bad });
  expect(r.works.status).toBe("ok");
  expect(r.github.status).toBe("unknown");
  expect(renderText(r)).toContain("unknown (GitHub unreachable: network down)");
});

test("missing db is unknown and median of nothing is unknown", async () => {
  const r = await buildReport({ dbPath: "/nonexistent/work.db", repo: "o/r", days: 14, now, authors: [], gh });
  expect(r.works.status).toBe("unknown");
  expect(median([])).toBe("unknown");
});

test("namesPr matches GitHub's owner/repo#N revert body and rejects longer numbers", () => {
  const target = { number: 10, title: "Add x", body: "", author: "a", mergedAt: "", url: "https://github.com/rfcclub/anima/pull/10" };
  const mk = (body: string) => ({ number: 11, title: 'Revert "Add x"', body, author: "a", mergedAt: "", url: "" });
  expect(namesPr(mk("Reverts rfcclub/anima#10"), target)).toBe(true);
  expect(namesPr(mk("Reverts rfcclub/anima#100"), target)).toBe(false);
  expect(namesPr(mk("see https://github.com/rfcclub/anima/pull/100"), target)).toBe(false);
  expect(namesPr(mk("see https://github.com/rfcclub/anima/pull/10"), target)).toBe(true);
  expect(namesPr(mk("Reverts other/repo#10"), target)).toBe(false);
});
