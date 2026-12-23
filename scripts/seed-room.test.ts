import { describe, expect, test } from "bun:test";
import { resolveRosterBoot } from "./seed-room";

describe("resolveRosterBoot", () => {
  test("uses explicit bootFiles when soul is provided", () => {
    expect(
      resolveRosterBoot({
        name: "alpha",
        bootFiles: { soul: "CUSTOM_SOUL.md", additional: ["MEMORY.md", "  ", "IDENTITY.md"] },
        bootSequence: ["IGNORED"],
      }),
    ).toEqual({
      soul: "CUSTOM_SOUL.md",
      additional: ["MEMORY.md", "IDENTITY.md"],
    });
  });

  test("normalizes bootSequence entries without an extension to .md and keeps explicit extensions", () => {
    expect(
      resolveRosterBoot({
        name: "beta",
        bootSequence: ["SOUL", "config/profile.json", "notes/daily"],
      }),
    ).toEqual({
      soul: "SOUL.md",
      additional: ["config/profile.json", "notes/daily.md"],
    });
  });

  test("falls back to SOUL.md when entry is missing or empty", () => {
    expect(resolveRosterBoot(undefined)).toEqual({ soul: "SOUL.md", additional: [] });
    expect(resolveRosterBoot({ name: "gamma" })).toEqual({ soul: "SOUL.md", additional: [] });
    expect(resolveRosterBoot({ name: "delta", bootSequence: ["  ", ""] })).toEqual({
      soul: "SOUL.md",
      additional: [],
    });
  });
});
