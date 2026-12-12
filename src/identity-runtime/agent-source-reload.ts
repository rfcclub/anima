import { statSync } from "node:fs";
import { basename } from "node:path";

/**
 * Cheap identity-source freshness check for a served agent projection
 * (rfcclub/anima#829).
 *
 * The agent loader reads an agent's identity sources once, so a projection
 * compiled from that snapshot kept serving edited-away text until the whole
 * server restarted. This reloader re-runs the agent load only when one of the
 * files it was built from changed on disk, and keeps the last good projection
 * when a reload fails (an editor's half-written file must not break a join).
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

export interface LoadedSources<TAgent> {
  agent: TAgent;
  /** Every file the agent load read, so the next compile can tell whether it is stale. */
  sourceFiles: readonly string[];
}

export interface AgentProjection<TAgent, TCompiler> extends LoadedSources<TAgent> {
  compiler: TCompiler;
}

export interface AgentSourceReloaderOptions<TAgent, TCompiler> {
  /**
   * Read the agent's identity sources again. `previous` is the agent the last good projection
   * was built from, so a reload can reuse its live stores instead of rebuilding them.
   */
  load(previous?: TAgent): Promise<LoadedSources<TAgent>>;
  compilerFor(agent: TAgent): TCompiler;
  /** An already loaded agent, so construction does not read the sources twice. */
  initial?: LoadedSources<TAgent>;
  log?: (level: "info" | "warn", message: string, fields?: Record<string, unknown>) => void;
}

export class AgentSourceReloader<TAgent, TCompiler> {
  private readonly log: NonNullable<AgentSourceReloaderOptions<TAgent, TCompiler>["log"]>;
  private state: { projection: AgentProjection<TAgent, TCompiler>; stamps: Record<string, SourceStamp | undefined> } | undefined;
  /** Serializes reloads so two concurrent joins cannot both rebuild from a half-read state. */
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: AgentSourceReloaderOptions<TAgent, TCompiler>) {
    this.log = options.log ?? (() => {});
    if (options.initial) this.adopt(options.initial);
  }

  /** The projection to serve, rebuilt only when one of its source files changed. */
  async current(): Promise<AgentProjection<TAgent, TCompiler>> {
    return this.serialized(async () => {
      if (!this.state) {
        const loaded = await this.options.load();
        this.state = { projection: this.compose(loaded), stamps: stampSources(loaded.sourceFiles) };
        return this.state.projection;
      }
      const changed = changedSources(this.state.stamps, stampSources(this.state.projection.sourceFiles));
      if (changed.length === 0) return this.state.projection;

      let loaded: LoadedSources<TAgent>;
      try {
        loaded = await this.options.load(this.state.projection.agent);
      } catch (error) {
        // Keep serving the last good projection; the next join retries the reload.
        this.log("warn", "identity sources reload failed; keeping the previous projection", {
          files: changed.map((path) => basename(path)),
          error: error instanceof Error ? error.message : String(error),
        });
        return this.state.projection;
      }
      this.state = { projection: this.compose(loaded), stamps: stampSources(loaded.sourceFiles) };
      this.logReload(changed);
      return this.state.projection;
    });
  }

  private adopt(loaded: LoadedSources<TAgent>): void {
    this.state = { projection: this.compose(loaded), stamps: stampSources(loaded.sourceFiles) };
  }

  private compose(loaded: LoadedSources<TAgent>): AgentProjection<TAgent, TCompiler> {
    return {
      agent: loaded.agent,
      sourceFiles: loaded.sourceFiles,
      compiler: this.options.compilerFor(loaded.agent),
    };
  }

  private logReload(changed: readonly string[]): void {
    if (changed.length === 0) return;
    this.log("info", "identity sources reloaded", { files: changed.map((path) => basename(path)) });
  }

  private serialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.catch(() => undefined);
    return run;
  }
}

function stampOf(path: string): SourceStamp | undefined {
  try {
    const stat = statSync(path);
    return stat.isFile() ? { mtimeMs: stat.mtimeMs, size: stat.size } : undefined;
  } catch {
    return undefined;
  }
}
