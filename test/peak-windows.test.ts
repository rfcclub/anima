import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModeMap, PeakWindow } from "../src/config/types";
import type { Provider, ProviderRequest, ProviderResponse } from "../src/providers/interface";
import { inPeak, parsePeakWindows } from "../src/providers/peak-windows";
import { ProviderRegistry } from "../src/providers/registry";
import { ModeRouter } from "../src/providers/router";
import { CircuitBreaker } from "../src/providers/circuit-breaker";

const breaker = () => new CircuitBreaker(join(mkdtempSync(join(tmpdir(), "peak-br-")), "breaker.json"));

const CN: PeakWindow[] = [
  { days: ["mon", "tue", "wed", "thu", "fri"], start: "09:00", end: "12:00", utcOffset: "+08:00" },
  { days: ["mon", "tue", "wed", "thu", "fri"], start: "14:00", end: "18:00", utcOffset: "+08:00" },
];
const at = (iso: string) => Date.parse(iso);

test("start is inclusive and end exclusive in both windows", () => {
  expect(inPeak(CN, at("2027-01-04T00:59:00Z"))).toBe(false); // Mon 08:59 +08
  expect(inPeak(CN, at("2027-01-04T01:00:00Z"))).toBe(true); // Mon 09:00
  expect(inPeak(CN, at("2027-01-04T03:59:00Z"))).toBe(true); // 11:59
  expect(inPeak(CN, at("2027-01-04T04:00:00Z"))).toBe(false); // 12:00
  expect(inPeak(CN, at("2027-01-04T05:59:00Z"))).toBe(false); // 13:59
  expect(inPeak(CN, at("2027-01-04T06:00:00Z"))).toBe(true); // 14:00
  expect(inPeak(CN, at("2027-01-04T09:59:00Z"))).toBe(true); // 17:59
  expect(inPeak(CN, at("2027-01-04T10:00:00Z"))).toBe(false); // 18:00
});

test("the weekday is read in the declared offset, not the host's", () => {
  // Sat 01:00 UTC is still Fri 17:00 in -08:00? No: Fri 17:00 -08 is Sat 01:00 UTC.
  const us: PeakWindow[] = [{ days: ["fri"], start: "16:00", end: "18:00", utcOffset: "-08:00" }];
  expect(inPeak(us, at("2027-01-09T00:00:00Z"))).toBe(true); // Fri 16:00 -08, Sat in UTC
  expect(inPeak(us, at("2027-01-09T02:00:00Z"))).toBe(false); // Fri 18:00 -08
  // Mon 07:30 UTC is Mon 15:30 +08; Sun 22:00 UTC is Mon 06:00 +08 (outside), Fri 23:00 UTC is Sat +08.
  expect(inPeak(CN, at("2027-01-08T23:00:00Z"))).toBe(false);
  expect(inPeak(CN, at("2027-01-03T17:30:00Z"))).toBe(false); // Sun UTC, Mon 01:30 +08
  expect(inPeak(CN, at("2027-01-08T09:59:00Z"))).toBe(true); // Fri 17:59 +08
  expect(inPeak(CN, at("2027-01-09T01:00:00Z"))).toBe(false); // Sat 09:00 +08
});

test("no windows means never peak", () => {
  expect(inPeak(undefined, at("2027-01-04T01:00:00Z"))).toBe(false);
  expect(inPeak([], at("2027-01-04T01:00:00Z"))).toBe(false);
});

test("malformed windows are rejected", () => {
  const ok = { days: ["mon"], start: "09:00", end: "12:00", utcOffset: "+08:00" };
  expect(parsePeakWindows([ok], "x")).toEqual([ok]);
  for (const bad of [
    "mon",
    [{ ...ok, days: [] }],
    [{ ...ok, days: ["monday"] }],
    [{ ...ok, start: "9:00" }],
    [{ ...ok, end: "24:00" }],
    [{ ...ok, start: "12:00", end: "09:00" }],
    [{ ...ok, start: "09:00", end: "09:00" }],
    [{ ...ok, utcOffset: "UTC+8" }],
    [{ ...ok, utcOffset: "+15:00" }],
    [{ ...ok, utcOffset: undefined }],
    [null],
  ]) {
    expect(() => parsePeakWindows(bad, "x")).toThrow();
  }
});

test("a provider file with a malformed window is skipped on load", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peak-"));
  const head = "id: p\nlabel: P\nbaseUrl: https://p.example/v1\napi: openai-completions\napiKey: k\nmodels:\n  - id: m\n";
  writeFileSync(join(dir, "bad.yaml"), `${head}    peakWindows:\n      - {days: [mon], start: "9", end: "12:00", utcOffset: "+08:00"}\n`);
  const warnings: string[] = [];
  const reg = await ProviderRegistry.load(dir, (m) => warnings.push(m));
  expect(reg.get("p")).toBeUndefined();
  expect(warnings.length).toBe(1);
});

const modeMap: ModeMap = {
  chatting: ["peak@pp", "plain@pp", "other@pp"],
  programming: [], image: [], private: [], philosophy: [], creative: [],
};

async function registryWithPeak(): Promise<ProviderRegistry> {
  const dir = mkdtempSync(join(tmpdir(), "peak-"));
  writeFileSync(join(dir, "pp.yaml"), [
    "id: pp", "label: PP", "baseUrl: https://p.example/v1", "api: openai-completions", "apiKey: k", "models:",
    "  - id: peak",
    "    peakWindows:",
    '      - {days: [mon, tue, wed, thu, fri], start: "09:00", end: "12:00", utcOffset: "+08:00"}',
    "  - id: plain",
    "  - id: other",
  ].join("\n"));
  return ProviderRegistry.load(dir);
}

function recorder(calls: string[], failing: string[] = []) {
  return (): Provider => ({
    name: "pp",
    async query(req: ProviderRequest): Promise<ProviderResponse> {
      calls.push(req.model ?? "");
      if (failing.includes(req.model ?? "")) throw new (await import("../src/providers/interface")).ProviderError("SERVER_ERROR", "pp", "down");
      return { message: { role: "assistant", content: req.model ?? "" } };
    },
  });
}

const req = (): ProviderRequest => ({ agent: "eli", mode: "edit", messages: [{ role: "user", content: "hi" }] });
const PEAK_NOW = at("2027-01-04T01:00:00Z");
const OFF_NOW = at("2027-01-04T04:00:00Z");

test("mode-map route: peak model goes last inside a window, order kept outside", async () => {
  for (const [now, expected] of [[PEAK_NOW, ["plain"]], [OFF_NOW, ["peak"]]] as [number, string[]][]) {
    const calls: string[] = [];
    const router = new ModeRouter(await registryWithPeak(), modeMap, { createProvider: recorder(calls), breaker: breaker(), now: () => now });
    await router.query(req(), "chatting");
    expect(calls).toEqual(expected);
  }
});

test("peak model is still used when every other entry fails", async () => {
  const calls: string[] = [];
  const router = new ModeRouter(await registryWithPeak(), { ...modeMap, chatting: ["peak@pp", "plain@pp"] }, { createProvider: recorder(calls, ["plain"]), breaker: breaker(), now: () => PEAK_NOW });
  await expect(router.query(req(), "chatting")).resolves.toBeDefined();
  expect(calls).toEqual(["plain", "peak"]);
});

test("chain route: the primary in a window is tried after its fallbacks, which keep their order", async () => {
  const calls: string[] = [];
  const router = new ModeRouter(await registryWithPeak(), modeMap, {
    createProvider: recorder(calls, ["plain"]), breaker: breaker(),
    now: () => PEAK_NOW,
    providerConfig: { model: "peak", type: "pp", retry: 1, fallback: [{ model: "plain", type: "pp", retry: 1 }, { model: "other", type: "pp", retry: 1 }] } as never,
  });
  await router.query(req(), "chatting");
  expect(calls).toEqual(["plain", "other"]);
});

test("downgrade route keeps only approved models and still puts the peak one last", async () => {
  const calls: string[] = [];
  const router = new ModeRouter(await registryWithPeak(), modeMap, {
    createProvider: recorder(calls, ["other"]), breaker: breaker(),
    now: () => PEAK_NOW,
    priceOf: () => ({ inputPerMTok: 1, outputPerMTok: 1 }) as never,
    budget: { check: () => ({ state: "exceeded", action: "downgrade", downgradeTo: ["peak@pp", "other@pp"] }) as never },
  });
  await router.query(req(), "chatting");
  expect(calls).toEqual(["other", "peak"]);
});
