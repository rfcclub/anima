import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorSubstrateView, buildHostCheckpoint, buildHostPublish, hostBaseSha, optionalBaseSha } from "../../src/work/production";
import { MappedFilesystemAdapter } from "../../src/substrate/mapped-filesystem-adapter";
import { DefaultSubstrateViewLayer } from "../../src/substrate/default-view-layer";
import type { Publisher } from "../../src/work/publish";
import type { WorkRecord } from "../../src/work/store";

const publisher = {} as unknown as Publisher;
const work = { root: "/w/r/w0123456" } as unknown as WorkRecord;

describe("buildHostPublish", () => {
  test("is absent unless work.hostPublish is true, so production keeps declining a dirty tree", () => {
    expect(buildHostPublish({ hostPublish: false }, publisher)).toBeUndefined();
  });

  test("is a function when work.hostPublish is true", () => {
    expect(typeof buildHostPublish({ hostPublish: true }, publisher)).toBe("function");
  });
});

describe("buildHostCheckpoint", () => {
  test("is bound whether or not work.hostPublish is on: a limit stop checkpoints even with the host publish off", () => {
    expect(typeof buildHostCheckpoint()).toBe("function");
  });
});

describe("hostBaseSha", () => {
  test("reads the base commit the host recorded at clone time, next to the work root, and never asks the author's tree", () => {
    const paths: string[] = [];
    const read = hostBaseSha((path) => { paths.push(path); return `${"a".repeat(40)}\n`; });

    expect(read(work)).toBe("a".repeat(40));
    expect(paths).toEqual(["/w/r/w0123456.base-sha"]);
  });

  test("a work without a recorded base declines (fail closed)", () => {
    const read = hostBaseSha(() => { throw new Error("ENOENT"); });
    expect(() => read(work)).toThrow("no recorded base commit");
  });

  test("a recorded value that is not a full commit id is refused", () => {
    for (const bad of ["master", "abc123", `${"g".repeat(40)}`, `${"a".repeat(41)}`, ""]) {
      expect(() => hostBaseSha(() => bad)(work)).toThrow("not a commit id");
    }
  });
});

describe("optionalBaseSha", () => {
  test("passes the host's recorded base through, so production records tree facts", () => {
    const read = optionalBaseSha(hostBaseSha(() => `${"a".repeat(40)}\n`));
    expect(read(work)).toBe("a".repeat(40));
  });

  test("a work without a trusted base yields null instead of throwing", () => {
    const read = optionalBaseSha(hostBaseSha(() => { throw new Error("ENOENT"); }));
    expect(read(work)).toBeNull();
  });

  test("a recorded value that is not a commit id yields null, never a guess", () => {
    expect(optionalBaseSha(hostBaseSha(() => "master"))(work)).toBeNull();
  });
});

describe("authorSubstrateView (rfcclub/anima#420)", () => {
  test("an author with no substrate map has no view, so the session is not blocked", async () => {
    const resolve = authorSubstrateView({ substrate: async () => ({}) });
    expect(await resolve("finn")).toBeUndefined();
  });

  test("a map that exists but cannot be loaded is a failure, not an empty view", async () => {
    const resolve = authorSubstrateView({ substrate: async () => ({ substrateError: new Error("map is not readable") }) });
    await expect(resolve("finn")).rejects.toThrow(/map is not readable/);
  });

  test("a map that loads builds the programming view for the map's own agent", async () => {
    const root = mkdtempSync(join(tmpdir(), "author-view-"));
    try {
      mkdirSync(join(root, "project"), { recursive: true });
      writeFileSync(join(root, "soul.md"), "# Identity\nA test author.");
      writeFileSync(join(root, "project", "history.md"), "# Project\nEarlier work on the parser.");
      const adapter = new MappedFilesystemAdapter(JSON.stringify({
        version: 1, agent_id: "canonical-author", substrate_type: "test", root,
        required_scopes: ["identity_core"],
        scopes: {
          identity_core: { description: "Identity", required: true, sources: [{ type: "paths", paths: ["soul.md"], trust: "high", weight: 1 }] },
          project: { description: "Project", required: false, sources: [{ type: "paths", paths: ["project/*.md"], trust: "medium", weight: 0.9 }] },
        },
      }));
      const resolve = authorSubstrateView({ substrate: async () => ({ substrateAdapter: adapter, substrateViewLayer: new DefaultSubstrateViewLayer() }) });
      const view = await resolve("aliased-room");
      expect(view?.activity).toBe("programming");
      expect(view?.scopes).toContain("project");
      expect(view?.text).toContain("Earlier work on the parser.");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
