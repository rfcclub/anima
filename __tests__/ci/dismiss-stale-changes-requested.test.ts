import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "../../.github/scripts/dismiss-stale-changes-requested.sh");

/**
 * Runs the dismissal script against a fake `gh` on PATH. The fake serves the review list from a fixture,
 * answers head reads from a queue (the last value repeats) and records every dismissal call.
 */
function run(opts: { reviews: object[]; heads: string[]; headSha: string }) {
  const dir = mkdtempSync(join(tmpdir(), "dismiss-stale-"));
  writeFileSync(join(dir, "reviews.json"), JSON.stringify(opts.reviews));
  writeFileSync(join(dir, "heads.txt"), opts.heads.join("\n") + "\n");
  writeFileSync(join(dir, "gh"), `#!/usr/bin/env bash
args="$*"
case "$args" in
  *"-X PUT"*) echo "$args" >> "${dir}/calls.txt" ;;
  *"/reviews?per_page=100"*) cat "${dir}/reviews.json" ;;
  *"--jq .head.sha"*)
    head -n 1 "${dir}/heads.txt"
    if [ "$(wc -l < "${dir}/heads.txt")" -gt 1 ]; then tail -n +2 "${dir}/heads.txt" > "${dir}/heads.next"; mv "${dir}/heads.next" "${dir}/heads.txt"; fi ;;
  *) echo "unexpected gh call: $args" >&2; exit 9 ;;
esac
`);
  chmodSync(join(dir, "gh"), 0o755);
  const proc = Bun.spawnSync(["bash", SCRIPT], {
    env: { PATH: `${dir}:${process.env.PATH}`, REPO: "o/r", PR: "7", HEAD_SHA: opts.headSha },
  });
  const calls = existsSync(join(dir, "calls.txt")) ? readFileSync(join(dir, "calls.txt"), "utf8").trim().split("\n") : [];
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString(), calls };
}

const OLD = "1111111111111111111111111111111111111111";
const NEW = "2222222222222222222222222222222222222222";
const NEWER = "3333333333333333333333333333333333333333";
const review = (id: number, user: string, state: string, commit: string, at: string) => ({
  id, user: { login: user }, state, commit_id: commit, submitted_at: at,
});

describe("dismiss-stale-changes-requested.sh", () => {
  test("dismisses a change request left on an older head and leaves one on the current head", () => {
    const r = run({
      headSha: NEW,
      heads: [NEW],
      reviews: [
        review(1, "alice", "CHANGES_REQUESTED", OLD, "2026-12-10T10:00:00Z"),
        review(2, "bob", "CHANGES_REQUESTED", NEW, "2026-12-10T11:00:00Z"),
      ],
    });
    expect(r.code).toBe(0);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toContain("/pulls/7/reviews/1/dismissals");
  });

  test("does not dismiss a reviewer whose latest state is an approval", () => {
    const r = run({
      headSha: NEW,
      heads: [NEW],
      reviews: [
        review(1, "alice", "CHANGES_REQUESTED", OLD, "2026-12-10T10:00:00Z"),
        review(2, "alice", "APPROVED", OLD, "2026-12-10T10:30:00Z"),
      ],
    });
    expect(r.code).toBe(0);
    expect(r.calls).toHaveLength(0);
  });

  test("stops without dismissing anything when the head moves between selecting reviews and dismissing", () => {
    // The script was started for NEW; by the time it re-reads the head, NEWER is current and bob may already
    // have reviewed it. Nothing may be dismissed on the stale snapshot.
    const r = run({
      headSha: NEW,
      heads: [NEWER],
      reviews: [
        review(1, "alice", "CHANGES_REQUESTED", OLD, "2026-12-10T10:00:00Z"),
        review(2, "bob", "CHANGES_REQUESTED", NEWER, "2026-12-10T11:00:00Z"),
      ],
    });
    expect(r.code).toBe(0);
    expect(r.calls).toHaveLength(0);
    expect(r.out).toContain("moved from");
  });

  test("fails and dismisses nothing when the head cannot be re-read", () => {
    const dir = mkdtempSync(join(tmpdir(), "dismiss-stale-"));
    writeFileSync(join(dir, "gh"), `#!/usr/bin/env bash
case "$*" in
  *"/reviews?per_page=100"*) echo '[{"id":1,"user":{"login":"alice"},"state":"CHANGES_REQUESTED","commit_id":"${OLD}","submitted_at":"2026-12-10T10:00:00Z"}]' ;;
  *"--jq .head.sha"*) echo "boom" >&2; exit 1 ;;
  *"-X PUT"*) echo "dismissed" >> "${dir}/calls.txt" ;;
esac
`);
    chmodSync(join(dir, "gh"), 0o755);
    const proc = Bun.spawnSync(["bash", SCRIPT], { env: { PATH: `${dir}:${process.env.PATH}`, REPO: "o/r", PR: "7", HEAD_SHA: NEW } });
    expect(proc.exitCode).toBe(1);
    expect(existsSync(join(dir, "calls.txt"))).toBe(false);
  });
});
