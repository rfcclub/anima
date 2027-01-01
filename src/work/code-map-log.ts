/**
 * One log record per code-map run (#1517), for the `code_map` tool and for review impact.
 * A record carries no file contents and no absolute paths.
 */
import { runFovea, type FoveaAction, type FoveaRequest, type RunFoveaOptions } from "./fovea";
import { redactSecrets } from "./publish-secrets";

export interface CodeMapRunRecord {
  event: "code_map_run";
  /** Who asked: the work's agent for the tool, or "review-impact" for a pull request review. */
  caller: string;
  action: FoveaAction;
  durationMs: number;
  outcome: "ok" | "error";
  /** Characters of output on success. */
  size?: number;
  /** The sanitized first line of the `Error:` text, or of a thrown error. */
  reason?: string;
}

const MAX_LOGGED_REASON_CHARS = 200;

/** First line of a failure, with absolute paths and secrets masked, cut to a short length. */
export function sanitizeCodeMapReason(text: string): string {
  const first = text.replace(/^Error:\s*/, "").split(/\r\n|[\n\r\u2028\u2029]/)[0] ?? "";
  const masked = redactSecrets(first)
    .replace(/(?<![\w.])(?:[A-Za-z]:)?[\\/](?=[^\s\\/])(?:[^:]|:(?!\s|$))*/g, "<path>")
    .replace(/[^\x20-\x7e]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return masked.slice(0, MAX_LOGGED_REASON_CHARS) || "unknown";
}

export function defaultLogCodeMap(record: CodeMapRunRecord): void {
  console.info(JSON.stringify(record));
}

/** Run the code map and write exactly one record, whether it returns text, returns `Error:` or throws. */
export async function runFoveaLogged(
  req: FoveaRequest,
  opts: RunFoveaOptions,
  meta: { caller: string; log?: (record: CodeMapRunRecord) => void },
  run: typeof runFovea = runFovea,
): Promise<string> {
  const log = meta.log ?? defaultLogCodeMap;
  const started = Date.now();
  const emit = (rest: Pick<CodeMapRunRecord, "outcome" | "size" | "reason">): void => {
    try {
      log({ event: "code_map_run", caller: meta.caller, action: req.action, durationMs: Date.now() - started, ...rest });
    } catch { /* a log sink must never fail the run */ }
  };
  let out: string;
  try {
    out = await run(req, opts);
  } catch (err) {
    emit({ outcome: "error", reason: sanitizeCodeMapReason(err instanceof Error ? err.message : String(err)) });
    throw err;
  }
  if (out.startsWith("Error:")) emit({ outcome: "error", reason: sanitizeCodeMapReason(out) });
  else emit({ outcome: "ok", size: out.length });
  return out;
}
