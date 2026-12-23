// An active order lane also runs reviews as work orders unless the config says shadow, so turning the lane on never
// leaves pull requests without a reviewer.
import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMeshJobsConfig } from "../../src/mesh-jobs/config";

function load(modes: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "review-order-default-"));
  const path = join(dir, "mesh-jobs.json");
  writeFileSync(path, JSON.stringify({
    gatewayUrl: "http://127.0.0.1:4321",
    workers: [{ agent: "writer" }, { agent: "reader" }],
    work: {
      enabled: true,
      author: "writer",
      authorActor: "writer-bot",
      authorMeshId: "writer-anima@host",
      enqueuer: "writer",
      base: "master",
      reviewers: [{ agent: "reader", meshId: "reader-anima@host", login: "reader-bot" }],
      externalReviewers: [],
      ...modes,
    },
  }));
  chmodSync(path, 0o600);
  try {
    return loadMeshJobsConfig(path)?.work?.reviewOrderMode;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("an active order lane runs reviews as work orders when reviewOrderMode is not set", () => {
  expect(load({ orderMode: "active" })).toBe("active");
});

test("an explicit shadow keeps the review order lane off", () => {
  expect(load({ orderMode: "active", reviewOrderMode: "shadow" })).toBe("shadow");
});

test("without an active order lane nothing is implied", () => {
  expect(load({})).toBeUndefined();
  expect(load({ orderMode: "shadow" })).toBeUndefined();
});
