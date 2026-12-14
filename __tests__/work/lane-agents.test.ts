import { describe, expect, test } from "bun:test";
import registry from "../../data/github-apps.json";
import { DEFAULT_LANE_EXCLUDED, laneAgents } from "../../src/work/lane-agents";

const apps = { erza: { slug: "erza-app" }, lumina: { slug: "lumina-app" }, aria: { slug: "aria-app" }, coda: { slug: "coda-app" }, iris: { slug: "iris-app" } };
const config = { author: "erza", authorActor: "erza-configured[bot]", extraAuthors: [{ agent: "vesta" }] };

describe("laneAgents", () => {
  test("runs the configured authors first, then every other agent with a GitHub App", () => {
    const lane = laneAgents(config, {}, apps);
    expect(lane.authors).toEqual(["erza", "vesta"]);
    expect(lane.agents).toEqual(["erza", "vesta", "lumina", "iris"]);
  });

  test("keeps a configured actor and derives the App login for the added agents", () => {
    const { actors } = laneAgents(config, {}, apps);
    expect(actors.erza).toBe("erza-configured[bot]");
    expect(actors.lumina).toBe("lumina-app[bot]");
    // A configured author without an actor still fails closed.
    expect(actors.vesta).toBeUndefined();
  });

  test("leaves out the orchestrator and coda unless the environment says otherwise", () => {
    expect([...DEFAULT_LANE_EXCLUDED]).toEqual(["aria", "coda"]);
    expect(laneAgents(config, {}, apps).agents).not.toContain("aria");
    const custom = laneAgents(config, { ANIMA_WORK_ORDER_EXCLUDE: "lumina, iris" }, apps);
    expect(custom.agents).toEqual(["erza", "vesta", "aria", "coda"]);
  });

  test("never excludes a configured author", () => {
    expect(laneAgents(config, { ANIMA_WORK_ORDER_EXCLUDE: "erza" }, apps).agents[0]).toBe("erza");
  });

  test("uses the checked-in App registry by default", () => {
    const [name, app] = Object.entries(registry as Record<string, { slug: string }>)[0]!;
    const lane = laneAgents(config, {});
    expect(lane.agents).toContain(name);
    expect(lane.actors[name]).toBe(`${app.slug}[bot]`);
  });
});
