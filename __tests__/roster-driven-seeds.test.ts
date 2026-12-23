// Pulse tick groups and autonomy seeds come from the roster, so any set of agent names works.
import { expect, test } from "bun:test";
import { autonomySeedsFrom } from "../src/garden/autonomy-seed";
import { pulseTicksFrom } from "../src/narrative/pulse-anima-ticks";

test("autonomy seeds follow each roster entry's autonomy field", () => {
  const seeds = autonomySeedsFrom([{ name: "one", autonomy: "trusted" }, { name: "two", autonomy: "proving" }, { name: "three" }]);
  expect(seeds).toEqual([
    { agentId: "one", actionClass: "code-change", level: 2 },
    { agentId: "one", actionClass: "review", level: 2 },
    { agentId: "two", actionClass: "code-change", level: 1 },
  ]);
});

test("pulse ticks follow the roster groups and ignore malformed ones", () => {
  expect(pulseTicksFrom({ pulseAnimaTicks: [["a", "b", "c", "d"], ["too", "short"]] })).toEqual([["a", "b", "c", "d"]]);
  expect(pulseTicksFrom({})).toEqual([]);
});
