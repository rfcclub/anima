/**
 * What providers said when a turn failed, kept in its own small file. The disk is written for every error, so the
 * size is capped: at the cap the file replaces the previous one, and at most two caps are ever on disk.
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const PROVIDER_ERROR_LOG_CAP_BYTES = 1024 * 1024;

export function defaultProviderErrorLogPath(): string {
  return join(process.env.ANIMA_HOME ?? join(homedir(), ".anima"), "logs", "provider-errors.log");
}

export function createProviderErrorLog(
  path: string,
  capBytes: number = PROVIDER_ERROR_LOG_CAP_BYTES,
): (fields: Record<string, unknown>) => void {
  return (fields) => {
    try {
      const line = `${JSON.stringify({ ts: new Date().toISOString(), ...fields })}\n`;
      mkdirSync(dirname(path), { recursive: true });
      let size = 0;
      try {
        size = statSync(path).size;
      } catch {
        // No file yet.
      }
      // A rename only touches metadata; nothing already written is written again.
      if (size > 0 && size + Buffer.byteLength(line) > capBytes) renameSync(path, `${path}.1`);
      appendFileSync(path, line, { mode: 0o600 });
    } catch {
      // Diagnostics only: a full or read-only disk must not fail the turn.
    }
  };
}
