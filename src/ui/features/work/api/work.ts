import { readLaneReport } from "../../../../work/telemetry";
import { resolveWorkDbPath } from "../../../../work/store";
import { readWorkProjection } from "../../../../work/projection";
import { json } from "../../../utils/http";

/** The castle's view of the work store: read-only, bounded and sanitised. Needs no Mesh credential. */
export function handleWork(_req: Request): Response {
  return json(readWorkProjection());
}

/**
 * The lane report (rfcclub/anima#715): per adapter, per author and per model over an optional window, read from the
 * local work database only. A store without telemetry records yet is an empty report, never an error.
 */
export function handleWorkTelemetry(req: Request): Response {
  const url = new URL(req.url);
  const since = url.searchParams.get("since") ?? undefined;
  const until = url.searchParams.get("until") ?? undefined;
  try {
    return json(readLaneReport(resolveWorkDbPath(), {
      ...(since ? { since } : {}), ...(until ? { until } : {}),
    }));
  } catch (error) {
    if (error instanceof RangeError) return json({ error: error.message }, 400);
    throw error;
  }
}
