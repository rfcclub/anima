import { statSync } from "node:fs";

/**
 * Cheap freshness stamps for the identity files an agent load read
 * (rfcclub/anima#829).
 *
 * The stamp of a source only tells the truth about the content that was read
 * when it is taken *before* the read: a stamp taken afterwards describes a file
 * that may already have been edited, and then the stale content is served until
 * the next edit. Loaders therefore stamp their candidate paths first and hand
 * the stamps along with the paths.
 */

export interface SourceStamp {
  mtimeMs: number;
  size: number;
}

/** Stat each source path; a path that cannot be inspected stamps as undefined. */
export function stampSources(paths: readonly string[]): Record<string, SourceStamp | undefined> {
  const stamps: Record<string, SourceStamp | undefined> = {};
  for (const path of paths) stamps[path] = stampOf(path);
  return stamps;
}

/** Every path whose stamp differs, including paths that appeared or disappeared. */
export function changedSources(
  before: Record<string, SourceStamp | undefined>,
  after: Record<string, SourceStamp | undefined>,
): string[] {
  const paths = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changed: string[] = [];
  for (const path of paths) {
    const left = before[path];
    const right = after[path];
    if (left?.mtimeMs !== right?.mtimeMs || left?.size !== right?.size) changed.push(path);
  }
  return changed;
}

/** Stamp one path; a missing or non-file path stamps as undefined. */
export function stampOf(path: string): SourceStamp | undefined {
  try {
    const stat = statSync(path);
    return stat.isFile() ? { mtimeMs: stat.mtimeMs, size: stat.size } : undefined;
  } catch {
    return undefined;
  }
}
