/**
 * Which provider each order-lane slot uses. A provider plan limits how many requests may run at once, so each entry
 * names a provider, a model and the number of slots it gets; the lane runs at most the sum of those slots, and several
 * slots may share one provider. Unset means the single provider of the work config, as before.
 */
export interface LaneProvider {
  provider: string;
  model: string;
  slots: number;
}

export const LANE_PROVIDERS_ENV = "ANIMA_WORK_ORDER_PROVIDERS";
export const MAX_LANE_SLOTS = 32;

/**
 * Reads `provider:model:slots` entries separated by commas. The provider ends at the first ":" and the slot count starts
 * at the last, so a model name may contain ":". One bad entry refuses the whole value: half a lane layout is not one.
 */
export function parseLaneProviders(raw: string | undefined): { lanes: LaneProvider[] } | { error: string } | null {
  if (!raw?.trim()) return null;
  const lanes: LaneProvider[] = [];
  let total = 0;
  for (const entry of raw.split(",").map((e) => e.trim()).filter(Boolean)) {
    const first = entry.indexOf(":");
    const last = entry.lastIndexOf(":");
    const provider = entry.slice(0, first).trim();
    const model = entry.slice(first + 1, last).trim();
    const count = entry.slice(last + 1).trim();
    const slots = Number(count);
    if (first < 0 || last <= first || !provider || !model || !/^\d+$/.test(count) || slots < 1) {
      return { error: `bad entry "${entry}": expected provider:model:slots with slots of 1 or more` };
    }
    total += slots;
    lanes.push({ provider, model, slots });
  }
  if (lanes.length === 0) return { error: "no entries" };
  if (total > MAX_LANE_SLOTS) return { error: `${total} slots in all; the limit is ${MAX_LANE_SLOTS}` };
  return { lanes };
}

/** The first provider the host cannot create, or null. A typo would otherwise fail every order given that slot. */
export async function unknownLaneProvider(
  lanes: readonly LaneProvider[],
  create: (config: { type: string; model: string }) => Promise<unknown>,
): Promise<string | null> {
  for (const lane of lanes) {
    try {
      await create({ type: lane.provider, model: lane.model });
    } catch {
      return lane.provider;
    }
  }
  return null;
}
