import { test, expect } from "bun:test";
import { buildWingChambers, ROSTER_AGENTS } from "../../src/ui/features/castle/lib/chambers";
import { EAST_WING_CHAMBERS } from "../../src/ui/features/castle/lib/east-wing-chambers";
import { MAP_WIDTH, MAP_HEIGHT } from "../../src/ui/features/castle/engine/pixi-stage";

function overlaps(a: { left: number; top: number; width: number; height: number }, b: typeof a): boolean {
  return a.left < b.left + b.width && a.left + a.width > b.left && a.top < b.top + b.height && a.top + a.height > b.top;
}

test("EAST_WING_CHAMBERS derives 8 chambers from data/colony.json", () => {
  const expected = buildWingChambers(ROSTER_AGENTS, "east").map((c) => c.id);
  expect(EAST_WING_CHAMBERS.length).toBe(8);
  expect(EAST_WING_CHAMBERS.map((c) => c.id)).toEqual(expected);
});

test("buildWingChambers assigns entries 9-16 to east when no wing is defined, or filters by wing", () => {
  const synthetic = Array.from({ length: 18 }, (_, i) => ({ name: `east-test-${i}` }));
  const fallbackEast = buildWingChambers(synthetic, "east");
  expect(fallbackEast.map((c) => c.id)).toEqual(synthetic.slice(8, 16).map((a) => a.name));

  const explicit = buildWingChambers(
    [
      { name: "west-only", wing: "west" },
      { name: "east-one", wing: "east", chamberLabel: "East One", color: "#abcdef" },
      { name: "unassigned" },
    ],
    "east",
  );
  expect(explicit.map((c) => c.id)).toEqual(["east-one"]);
  expect(explicit[0]!.label).toBe("East One");
  expect(explicit[0]!.desc).toBe("Chamber");
  expect(explicit[0]!.color).toBe("#abcdef");
});

test("each chamber sits fully inside the 1920x1080 canvas", () => {
  for (const c of EAST_WING_CHAMBERS) {
    expect(c.rect.left).toBeGreaterThanOrEqual(0);
    expect(c.rect.top).toBeGreaterThanOrEqual(0);
    expect(c.rect.left + c.rect.width).toBeLessThanOrEqual(MAP_WIDTH);
    expect(c.rect.top + c.rect.height).toBeLessThanOrEqual(MAP_HEIGHT);
  }
});

test("chambers do not overlap each other", () => {
  for (let i = 0; i < EAST_WING_CHAMBERS.length; i++) {
    for (let j = i + 1; j < EAST_WING_CHAMBERS.length; j++) {
      expect(overlaps(EAST_WING_CHAMBERS[i].rect, EAST_WING_CHAMBERS[j].rect)).toBe(false);
    }
  }
});
