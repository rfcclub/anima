/**
 * Evidence-bundle export for offline harness evolution (rfcclub/anima#774).
 *
 * The one thing an evaluation may produce is a bundle: the manifest it read, the digests it pinned, the metrics
 * of both sides and the gate decision. There is no deploy step here and no field that could be read as one —
 * `autoDeploy` is typed as the literal `false`. Writing a bundle is a plain file write under a directory the
 * caller names; nothing outside that directory is touched and no production state is read.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { EvaluationBundle } from "./evaluate";

export interface BundleFile {
  /** Where the bundle was written. */
  path: string;
  /** Bytes written. */
  bytes: number;
}

/** Canonical JSON for a bundle: sorted keys, so two equal bundles are byte-identical evidence. */
export function renderEvidenceBundle(bundle: EvaluationBundle): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value !== null && typeof value === "object") {
      const source = value as Record<string, unknown>;
      return Object.fromEntries(Object.keys(source).sort().map((key) => [key, canonical(source[key])]));
    }
    return value;
  };
  return `${JSON.stringify(canonical(bundle), null, 2)}\n`;
}

/**
 * Write one bundle. The directory must be absolute: a relative directory would depend on the process's cwd, and
 * evidence that lands in a different place than the operator believes is not evidence.
 */
export function writeEvidenceBundle(dir: string, bundle: EvaluationBundle): BundleFile {
  if (!isAbsolute(dir)) throw new RangeError(`bundle directory must be absolute: ${JSON.stringify(dir)}`);
  if (bundle.autoDeploy !== false) throw new RangeError("an evidence bundle never authorises a deployment");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "evidence.json");
  const text = renderEvidenceBundle(bundle);
  writeFileSync(path, text, "utf8");
  return { path, bytes: Buffer.byteLength(text, "utf8") };
}

/** Read back a bundle written by `writeEvidenceBundle`; the caller decides whether it is still current. */
export function readEvidenceBundle(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}
