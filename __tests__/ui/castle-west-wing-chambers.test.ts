import { test, expect } from "bun:test";
import { buildWingChambers, ROSTER_AGENTS } from "../../src/ui/features/castle/lib/chambers";
import { WEST_WING_CHAMBERS } from "../../src/ui/features/castle/lib/west-wing-chambers";
import { MAP_WIDTH, MAP_HEIGHT } from "../../src/ui/features/castle/engine/pixi-stage";

function overlaps(a: { left: number; top: number; width: number; height: number }, b: typeof a): boolean {
  return a.left < b.left + b.width && a.left + a.width > b.left && a.top < b.top + b.height && a.top + a.height > b.top;
}

test("WEST_WING_CHAMBERS derives 8 chambers from data/colony.json", () => {
  const expected = buildWingChambers(ROSTER_AGENTS, "west").map((c) => c.id);
  expect(WEST_WING_CHAMBERS.length).toBe(8);
  expect(WEST_WING_CHAMBERS.map((c) => c.id)).toEqual(expected);
});

test("buildWingChambers places synthetic agents with default fallback and explicit wing/metadata", () => {
  const synthetic = Array.from({ length: 12 }, (_, i) => ({
    name: `agent-${i}`,
    primaryCompany: "eng",
    roles: { eng: { title: `Role ${i}`, primary: true } },
  }));
  const fallbackWest = buildWingChambers(synthetic, "west");
  expect(fallbackWest.map((c) => c.id)).toEqual(synthetic.slice(0, 8).map((a) => a.name));
  expect(fallbackWest[0]!.label).toBe("Agent-0's Chamber");
  expect(fallbackWest[0]!.desc).toBe("Role 0");
  expect(fallbackWest[0]!.icon).toBe("🏠");
  expect(fallbackWest[0]!.color).toMatch(/^#[0-9a-fA-F]{6}$/);

  const explicit = buildWingChambers(
    [
      { name: "alpha", wing: "east" },
      { name: "beta", wing: "west", chamberLabel: "Beta Loft", chamberDesc: "Ops", chamberIcon: "🛠️", color: "#123456" },
    ],
    "west",
  );
  expect(explicit).toHaveLength(1);
  expect(explicit[0]).toMatchObject({
    id: "beta",
    label: "Beta Loft",
    desc: "Ops",
    icon: "🛠️",
    color: "#123456",
  });
});

test("each chamber sits fully inside the 1920x1080 canvas", () => {
  for (const c of WEST_WING_CHAMBERS) {
    expect(c.rect.left).toBeGreaterThanOrEqual(0);
    expect(c.rect.top).toBeGreaterThanOrEqual(0);
    expect(c.rect.left + c.rect.width).toBeLessThanOrEqual(MAP_WIDTH);
    expect(c.rect.top + c.rect.height).toBeLessThanOrEqual(MAP_HEIGHT);
  }
});

test("chambers do not overlap each other", () => {
  for (let i = 0; i < WEST_WING_CHAMBERS.length; i++) {
    for (let j = i + 1; j < WEST_WING_CHAMBERS.length; j++) {
      expect(overlaps(WEST_WING_CHAMBERS[i].rect, WEST_WING_CHAMBERS[j].rect)).toBe(false);
    }
  }
});

test("buildWingChambers caps explicit wing selections at 8 so every rect stays within MAP_HEIGHT", () => {
  const crowded = Array.from({ length: 10 }, (_, i) => ({
    name: `slot-${i}`,
    wing: "west" as const,
  }));
  const result = buildWingChambers(crowded, "west");
  expect(result.length).toBe(8);
  for (const c of result) {
    expect(c.rect.top + c.rect.height).toBeLessThanOrEqual(MAP_HEIGHT);
  }
});
