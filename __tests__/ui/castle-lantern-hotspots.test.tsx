import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { hotspotView, nameplatePosition, placeOfAgent, nextHotspotFocus, activeHotspotId, MAX_TOKENS, type HotspotFocus } from "../../src/ui/features/castle/lib/map-hotspot";
import { COMMON_ROOM_SPRITES, WING_SPRITES } from "../../src/ui/features/castle/lib/map-sprites";
import { WEST_WING_CHAMBERS } from "../../src/ui/features/castle/lib/west-wing-chambers";
import { EAST_WING_CHAMBERS } from "../../src/ui/features/castle/lib/east-wing-chambers";
import { MapHotspotLayer, TokenView } from "../../src/ui/features/castle/components/MapHotspotLayer";
import { RegionLabels } from "../../src/ui/features/castle/components/RegionLabels";
import { WestWingChambers } from "../../src/ui/features/castle/components/WestWingChambers";
import { EastWingChambers } from "../../src/ui/features/castle/components/EastWingChambers";
import { AGENT_COLOR_PALETTE } from "../../src/ui/features/castle/lib/chambers";
import { TOKEN_AGENT_IDS, tokenColors } from "../../src/ui/features/castle/lib/map-hotspot";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const tailwindCss = readFileSync(join(import.meta.dir, "../../src/ui/styles/tailwind.css"), "utf8");

const hall = COMMON_ROOM_SPRITES.find((s) => s.id === "hall")!;
const firstChamber = WEST_WING_CHAMBERS[0]!;
const secondChamber = WEST_WING_CHAMBERS[1]!;
const thirdChamber = WEST_WING_CHAMBERS[2]!;
const fourthChamber = EAST_WING_CHAMBERS[EAST_WING_CHAMBERS.length - 1]!;
const unknownAgentId = "unregistered-guest";
const cap = (id: string) => id.charAt(0).toUpperCase() + id.slice(1);
const escapeAttr = (s: string) => s.replace(/'/g, "&#x27;");

/** Visible text: markup with tags (and therefore attributes) removed. */
const visibleText = (html: string) => html.replace(/<[^>]*>/g, " ");
const EMOJI = /\p{Extended_Pictographic}/u;

describe("hotspotView", () => {
  test("an empty common room has no tokens and says so", () => {
    const v = hotspotView({ sprite: hall, occupants: [] });
    expect(v.tokens).toEqual([]);
    expect(v.more).toBe(0);
    expect(v.home).toBe(false);
    expect(v.away).toBe(false);
    expect(v.status).toBe("Nobody here yet.");
    expect(v.label).toBe("Town Hall, Meeting · Colony. Nobody here yet.");
  });

  test(`shows at most ${MAX_TOKENS} tokens and counts the rest`, () => {
    const v = hotspotView({ sprite: hall, occupants: ["gus", "pia", "milo", "eli"] });
    expect(v.tokens.map((t) => t.agentId)).toEqual(["gus", "pia", "milo"]);
    expect(v.more).toBe(1);
    expect(v.status).toBe("Gus, Pia, Milo and Eli are here.");
  });

  test("a meeting or pulse activity marks the room as talking", () => {
    expect(hotspotView({ sprite: hall, occupants: ["gus"], activities: { gus: "meeting:m-1" } }).talking).toBe(true);
    expect(hotspotView({ sprite: hall, occupants: ["rhea"], activities: { rhea: "pulse:observe" } }).talking).toBe(true);
    expect(hotspotView({ sprite: hall, occupants: ["hana"], activities: { hana: "wandering" } }).talking).toBe(false);
  });

  test("a chamber whose owner is home lists the owner first, then guests", () => {
    const v = hotspotView({ sprite: firstChamber, ownerId: firstChamber.id, occupants: [fourthChamber.id, firstChamber.id] });
    expect(v.home).toBe(true);
    expect(v.away).toBe(false);
    expect(v.tokens).toEqual([{ agentId: firstChamber.id, role: "owner" }, { agentId: fourthChamber.id, role: "guest" }]);
    expect(v.status).toBe(`${cap(firstChamber.id)} and ${cap(fourthChamber.id)} are in the room.`);
  });

  test("a chamber whose owner is home alone", () => {
    expect(hotspotView({ sprite: firstChamber, ownerId: firstChamber.id, occupants: [firstChamber.id] }).status).toBe(`${cap(firstChamber.id)} is home.`);
  });

  test("an empty chamber is away and says where the owner is", () => {
    const v = hotspotView({ sprite: secondChamber, ownerId: secondChamber.id, occupants: [], ownerPlaceId: "library" });
    expect(v.away).toBe(true);
    expect(v.home).toBe(false);
    expect(v.tokens).toEqual([]);
    expect(v.status).toBe(`${cap(secondChamber.id)} is at Library.`);
  });

  test("an empty chamber with the owner nowhere known", () => {
    expect(hotspotView({ sprite: secondChamber, ownerId: secondChamber.id, occupants: [], ownerPlaceId: null }).status).toBe(`${cap(secondChamber.id)} is away.`);
  });

  test("a chamber with guests but no owner is not dimmed, and still says where the owner is", () => {
    const v = hotspotView({ sprite: secondChamber, ownerId: secondChamber.id, occupants: [thirdChamber.id], ownerPlaceId: "library" });
    expect(v.away).toBe(false);
    expect(v.tokens).toEqual([{ agentId: thirdChamber.id, role: "guest" }]);
    expect(v.status).toBe(`${cap(secondChamber.id)} is at Library · ${cap(thirdChamber.id)} is visiting.`);
  });

  test("a chamber with guests and the owner nowhere known", () => {
    expect(hotspotView({ sprite: secondChamber, ownerId: secondChamber.id, occupants: [thirdChamber.id], ownerPlaceId: null }).status).toBe(`${cap(secondChamber.id)} is away · ${cap(thirdChamber.id)} is visiting.`);
  });

  test("the status and accessible name say what is happening, not only who is there", () => {
    const idle = hotspotView({ sprite: hall, occupants: ["alpha"] });
    const meeting = hotspotView({ sprite: hall, occupants: ["alpha"], activities: { alpha: "meeting:m-1" } });
    expect(idle.status).toBe("Alpha is here.");
    expect(meeting.status).toBe("Alpha is here. In a meeting.");
    expect(meeting.label).toBe("Town Hall, Meeting · Colony. Alpha is here. In a meeting.");
    expect(hotspotView({ sprite: hall, occupants: ["beta"], activities: { beta: "pulse:observe" } }).status).toBe("Beta is here. Running pulse-anima (observe).");
    expect(hotspotView({ sprite: hall, occupants: ["gamma"], activities: { gamma: "session:tech:s-1" } }).status).toBe("Gamma is here. In session tech.");
    expect(hotspotView({ sprite: firstChamber, ownerId: firstChamber.id, occupants: [firstChamber.id, fourthChamber.id], activities: { [firstChamber.id]: "meeting:m-2", [fourthChamber.id]: "meeting:m-2" } }).status)
      .toBe(`${cap(firstChamber.id)} and ${cap(fourthChamber.id)} are in the room. In a meeting.`);
  });
});

describe("hover and keyboard focus", () => {
  const run = (events: Array<Parameters<typeof nextHotspotFocus>[1]>) =>
    events.reduce<HotspotFocus>((s, e) => nextHotspotFocus(s, e), { hover: null, focus: null });

  test("leaving a hovered building returns the light to the focused one", () => {
    const s = run([{ type: "focus", id: "hall" }, { type: "enter", id: "library" }, { type: "leave", id: "library" }]);
    expect(activeHotspotId(s)).toBe("hall");
  });

  test("hover wins while the pointer is over a building", () => {
    expect(activeHotspotId(run([{ type: "focus", id: "hall" }, { type: "enter", id: "library" }]))).toBe("library");
  });

  test("blur clears focus but not hover; a stale leave does nothing", () => {
    expect(activeHotspotId(run([{ type: "enter", id: "forge" }, { type: "focus", id: "hall" }, { type: "blur", id: "hall" }]))).toBe("forge");
    expect(activeHotspotId(run([{ type: "enter", id: "forge" }, { type: "leave", id: "hall" }]))).toBe("forge");
    expect(activeHotspotId(run([{ type: "focus", id: "hall" }, { type: "blur", id: "hall" }]))).toBeNull();
  });
});

describe("nameplatePosition", () => {
  const size = { width: 300, height: 240 };
  test("goes to the right of a building when there is room", () => {
    expect(nameplatePosition({ left: 340, top: 95, width: 300, height: 230 }, size)).toEqual({ left: 664, top: 95 });
  });
  test("goes to the left near the right edge", () => {
    expect(nameplatePosition({ left: 1520, top: 660, width: 260, height: 260 }, size)).toEqual({ left: 1196, top: 660 });
  });
  test("stays inside the map vertically", () => {
    expect(nameplatePosition({ left: 100, top: 1000, width: 100, height: 60 }, size).top).toBe(1080 - 240 - 16);
    expect(nameplatePosition({ left: 100, top: -40, width: 100, height: 60 }, size).top).toBe(16);
  });
});

describe("placeOfAgent", () => {
  test("finds the place an agent is in, or null", () => {
    const presence = { chamber_milo: ["milo", "sam"], library: ["rhea"] };
    expect(placeOfAgent(presence, "sam")).toBe("chamber_milo");
    expect(placeOfAgent(presence, "bruno")).toBeNull();
  });
});

describe("MapHotspotLayer", () => {
  const html = renderToStaticMarkup(
    <MapHotspotLayer
      attr="data-chamber"
      presence={{
        [`chamber_${firstChamber.id}`]: [firstChamber.id],
        [`chamber_${thirdChamber.id}`]: [thirdChamber.id, secondChamber.id],
      }}
      activities={{}}
      items={WEST_WING_CHAMBERS.map((c) => ({ sprite: c, ownerId: c.id, placeIds: [`chamber_${c.id}`], onClick: () => {} }))}
    />,
  );

  test("each hotspot is a button named by place, people and activity", () => {
    expect((html.match(/<button/g) ?? []).length).toBe(8);
    expect(html).toContain(`data-chamber="${firstChamber.id}"`);
    expect(html).toContain(`aria-label="${escapeAttr(firstChamber.label)}, ${escapeAttr(firstChamber.desc)}. ${cap(firstChamber.id)} is home."`);
    expect(html).toContain(`aria-label="${escapeAttr(secondChamber.label)}, ${escapeAttr(secondChamber.desc)}. ${cap(secondChamber.id)} is at ${escapeAttr(thirdChamber.label)}."`);
  });

  test("draws no colored box, emoji or text label at rest", () => {
    // Only the three active tokens carry their inline background colour; chamber buttons do not.
    const buttonsOnly = html.replace(/<span[^>]*data-token="[^"]*"[^>]*>/g, "");
    for (const c of WEST_WING_CHAMBERS) expect(buttonsOnly).not.toContain(c.color);
    expect(visibleText(html)).not.toMatch(EMOJI);
    for (const c of WEST_WING_CHAMBERS) expect(visibleText(html)).not.toContain(c.label);
  });

  test("the only images drawn are occupant portraits", () => {
    const srcs = [...html.matchAll(/<img[^>]*src="([^"]*)"/g)].map((m) => m[1]);
    expect(srcs.length).toBe(3);
    for (const src of srcs) expect(src).toMatch(/^\/api\/vn\/portrait\//);
  });

  test("keeps a visible focus ring and leaves naming to the button", () => {
    // Tailwind v4 `outline-none` sets outline-style: none, which a width-only focus class cannot undo.
    expect(html).not.toMatch(/[\s"]outline-none[\s"]/);
    expect(html).not.toContain("focus:outline-none");
    for (const c of ["focus-visible:outline-solid", "focus-visible:outline-2", "focus-visible:outline-castle-lantern"]) expect(html).toContain(c);
  });

  test("marks home and away chambers and shows tokens", () => {
    expect((html.match(/castle-home-glow/g) ?? []).length).toBe(2);
    // 8 chambers: bruno and milo are home, the other 6 are empty.
    expect((html.match(/castle-away-veil/g) ?? []).length).toBe(6);
    expect((html.match(/data-token=/g) ?? []).length).toBe(3);
  });
});

describe("the three maps use the lantern hotspots", () => {
  const maps = [
    { name: "common rooms", html: renderToStaticMarkup(<RegionLabels />), sprites: [...COMMON_ROOM_SPRITES, ...WING_SPRITES], attrs: ["data-room", "data-wing"] },
    { name: "west wing", html: renderToStaticMarkup(<WestWingChambers />), sprites: WEST_WING_CHAMBERS, attrs: ["data-chamber"] },
    { name: "east wing", html: renderToStaticMarkup(<EastWingChambers />), sprites: EAST_WING_CHAMBERS, attrs: ["data-chamber"] },
  ];
  for (const m of maps) {
    test(`${m.name}: one button per hotspot, no colored box, no icon, no label`, () => {
      for (const s of m.sprites) {
        expect(m.html).toMatch(new RegExp(`<button[^>]*(${m.attrs.join("|")})="${s.id}"`));
        expect(m.html).not.toContain(s.color);
      }
      expect(m.html).not.toContain("/api/vn/asset-file/icons/");
      const text = visibleText(m.html.replace(/<button[^>]*data-nav[\s\S]*?<\/button>/g, ""));
      expect(text).not.toMatch(EMOJI);
    });
  }
});

describe("a portrait token falls back to the agent's own colour", () => {
  const html = renderToStaticMarkup(
    <MapHotspotLayer
      attr="data-chamber"
      presence={{
        [`chamber_${firstChamber.id}`]: [firstChamber.id],
        [`chamber_${thirdChamber.id}`]: [thirdChamber.id, secondChamber.id],
      }}
      activities={{}}
      items={WEST_WING_CHAMBERS.map((c) => ({ sprite: c, ownerId: c.id, placeIds: [`chamber_${c.id}`], onClick: () => {} }))}
    />,
  );

  test("maps a chamber agent to an inline palette color, and an unknown agent to bg-castle-muted with no override", () => {
    expect(tokenColors(firstChamber.id)).toMatchObject({ background: "bg-castle-muted", foreground: "text-castle-ink" });
    expect(tokenColors(firstChamber.id).color).toMatch(/^#[0-9a-fA-F]{6}$/);
    expect(tokenColors(fourthChamber.id).color).toMatch(/^#[0-9a-fA-F]{6}$/);
    expect(tokenColors(unknownAgentId)).toEqual({ background: "bg-castle-muted", foreground: "text-castle-ink" });
    expect(tokenColors(unknownAgentId).color).toBeUndefined();
  });

  test("every chamber owner resolves a palette colour", () => {
    for (const c of [...WEST_WING_CHAMBERS, ...EAST_WING_CHAMBERS]) {
      const colors = tokenColors(c.id);
      expect(colors.background).toBe("bg-castle-muted");
      expect(colors.color).toBe(c.color);
    }
  });

  test("a rendered token carries bg-castle-muted and its inline background colour", () => {
    for (const chamber of [firstChamber, thirdChamber, secondChamber]) {
      expect(html).toMatch(new RegExp(`data-token="${chamber.id}"[^>]*bg-castle-muted[^>]*style="background-color:${chamber.color}"`));
    }
  });

  test("the fallback initial is set in the ink foreground and clears 4.5:1 on every chamber and palette colour", () => {
    const ink = themeColor("castle-ink");
    for (const id of TOKEN_AGENT_IDS) {
      const { foreground, color } = tokenColors(id);
      expect(foreground).toBe("text-castle-ink");
      expect(color).toMatch(/^#[0-9a-fA-F]{6}$/);
      expect(contrast(color!, ink)).toBeGreaterThanOrEqual(4.5);
    }
    for (const paletteHex of AGENT_COLOR_PALETTE) {
      expect(contrast(paletteHex, ink)).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast(themeColor("castle-muted"), ink)).toBeGreaterThanOrEqual(4.5);
  });

  test("the rendered error state keeps the initial legible for chamber owners and an unknown agent", () => {
    const ink = themeColor("castle-ink");
    for (const [agentId, expectedColor] of [[fourthChamber.id, fourthChamber.color], [firstChamber.id, firstChamber.color], [unknownAgentId, undefined]] as const) {
      const fallback = renderToStaticMarkup(
        <TokenView token={{ agentId, role: "guest" }} failed={true} onPortraitError={() => {}} />,
      );
      expect(fallback).toContain(`data-token="${agentId}"`);
      expect(fallback).toContain("bg-castle-muted");
      expect(fallback).toContain("text-castle-ink");
      expect(fallback).toContain(`>${agentId.charAt(0).toUpperCase()}<`);
      expect(fallback).not.toContain("<img");
      if (expectedColor) {
        expect(fallback).toContain(`style="background-color:${expectedColor}"`);
        expect(contrast(expectedColor, ink)).toBeGreaterThanOrEqual(4.5);
      } else {
        expect(fallback).not.toContain("style=");
        expect(contrast(themeColor("castle-muted"), ink)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

/** The hex an `--color-<name>` @theme token declares. */
function themeColor(name: string): string {
  const match = tailwindCss.match(new RegExp(`--color-${name}:\\s*(#[0-9a-fA-F]{6})`));
  if (!match) throw new Error(`no --color-${name} token in tailwind.css`);
  return match[1]!;
}

/** WCAG 2.1 contrast ratio between two `#rrggbb` colours. */
function contrast(a: string, b: string): number {
  const luminance = (hex: string): number => {
    const [r, g, bl] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * bl!;
  };
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light! + 0.05) / (dark! + 0.05);
}

describe("the fallback utilities are in the shipped stylesheet", () => {
  // Tailwind v4 only emits a utility whose name appears literally in a scanned
  // source: `bg-${id}` leaves most agents with no rule at runtime, so compiling
  // the classes the component actually renders is the only honest check.
  const maps = [
    renderToStaticMarkup(<RegionLabels />),
    renderToStaticMarkup(<WestWingChambers />),
    renderToStaticMarkup(<EastWingChambers />),
    ...TOKEN_AGENT_IDS.map((agentId) =>
      renderToStaticMarkup(
        <MapHotspotLayer
          attr="data-room"
          presence={{ hall: [agentId] }}
          items={[{ sprite: hall, placeIds: ["hall"] }]}
        />,
      ),
    ),
    // The state that matters after a portrait error: the initial on its
    // backing. Compile these too so the shipped CSS is proven for the classes
    // that actually render in the fallback, including an unknown agent.
    ...[...TOKEN_AGENT_IDS, unknownAgentId].map((agentId) =>
      renderToStaticMarkup(
        <TokenView token={{ agentId, role: "guest" }} failed={true} onPortraitError={() => {}} />,
      ),
    ),
  ];
  const classNames = [
    ...new Set(
      maps
        .flatMap((m) => [...m.matchAll(/class="([^"]*)"/g)].flatMap((c) => c[1]!.split(/\s+/)))
        .filter((c) => c.length > 0),
    ),
  ];

  test("the component's own class attribute names the shared fallback background and ink utilities", () => {
    expect(classNames).toContain("bg-castle-muted");
    expect(classNames).toContain("text-castle-ink");
  });

  test("the fallback utilities are literals in the source the scanner reads", () => {
    const source = readFileSync(join(import.meta.dir, "../../src/ui/features/castle/lib/map-hotspot.ts"), "utf8");
    expect(source).not.toContain("bg-${");
    expect(source).toContain('"bg-castle-muted"');
    expect(source).toContain('"text-castle-ink"');
  });

  test("compiling those classes emits background and ink rules", async () => {
    const css = await compileClasses(classNames);
    expect(css).toMatch(/\.bg-castle-muted\s*\{[^}]*background-color:\s*var\(--color-castle-muted\)/);
    expect(css).toMatch(/\.text-castle-ink\s*\{[^}]*color:\s*var\(--color-castle-ink\)/);
  });
});

/** Compile src/ui/styles/tailwind.css with the real Tailwind compiler and
 *  return only the CSS for `candidates` — what the browser would receive. */
async function compileClasses(candidates: string[]): Promise<string> {
  const { compile } = await import("tailwindcss");
  const twRoot = dirname(dirname(Bun.resolveSync("tailwindcss", import.meta.dir)));
  const compiler = await compile(tailwindCss, {
    base: join(import.meta.dir, "../.."),
    loadStylesheet: async (id: string) => {
      if (id !== "tailwindcss") throw new Error(`unexpected stylesheet: ${id}`);
      const path = join(twRoot, "index.css");
      return { base: twRoot, content: readFileSync(path, "utf8"), path };
    },
  });
  return compiler.build(candidates);
}
