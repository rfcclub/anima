import type { PeakWindow } from "../config/types";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const OFFSET_RE = /^([+-])(\d{2}):(\d{2})$/;

/** Minutes east of UTC for an offset such as "+08:00", or undefined when malformed or out of range. */
function offsetMinutes(text: string): number | undefined {
  const m = OFFSET_RE.exec(text);
  if (!m) return undefined;
  const minutes = Number(m[2]) * 60 + Number(m[3]);
  if (Number(m[3]) > 59 || minutes > 14 * 60) return undefined;
  return m[1] === "-" ? -minutes : minutes;
}

function minuteOfDay(text: string): number | undefined {
  const m = TIME_RE.exec(text);
  return m ? Number(m[1]) * 60 + Number(m[2]) : undefined;
}

/** Validate a model's declared peak windows. Throws with a message naming the first problem. */
export function parsePeakWindows(value: unknown, where: string): PeakWindow[] {
  if (!Array.isArray(value)) throw new Error(`invalid peakWindows at ${where}: expected a list`);
  return value.map((raw, i) => {
    const at = `${where}[${i}]`;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`invalid peak window at ${at}: expected an object`);
    const w = raw as Record<string, unknown>;
    if (!Array.isArray(w.days) || w.days.length === 0 || !w.days.every((d) => typeof d === "string" && DAYS.includes(d))) {
      throw new Error(`invalid peak window at ${at}: days must be a non-empty list of ${DAYS.join(", ")}`);
    }
    if (typeof w.start !== "string" || minuteOfDay(w.start) === undefined) throw new Error(`invalid peak window at ${at}: start must be HH:MM`);
    if (typeof w.end !== "string" || minuteOfDay(w.end) === undefined) throw new Error(`invalid peak window at ${at}: end must be HH:MM`);
    if (minuteOfDay(w.start)! >= minuteOfDay(w.end)!) throw new Error(`invalid peak window at ${at}: start must be before end`);
    if (typeof w.utcOffset !== "string" || offsetMinutes(w.utcOffset) === undefined) {
      throw new Error(`invalid peak window at ${at}: utcOffset must look like +08:00`);
    }
    return { days: [...new Set(w.days as string[])], start: w.start, end: w.end, utcOffset: w.utcOffset };
  });
}

/** True when `nowMs` falls in a window: start inclusive, end exclusive, in the window's own offset. */
export function inPeak(windows: PeakWindow[] | undefined, nowMs: number): boolean {
  if (!windows?.length) return false;
  return windows.some((w) => {
    const local = new Date(nowMs + offsetMinutes(w.utcOffset)! * 60_000);
    const day = DAYS[local.getUTCDay()]!;
    const minute = local.getUTCHours() * 60 + local.getUTCMinutes();
    return w.days.includes(day) && minute >= minuteOfDay(w.start)! && minute < minuteOfDay(w.end)!;
  });
}

/** Stable split: entries not in peak keep their order, then the peak ones in their order. */
export function peakLast<T>(entries: T[], isPeak: (entry: T) => boolean): T[] {
  return [...entries.filter((e) => !isPeak(e)), ...entries.filter(isPeak)];
}
