import { basename } from "node:path";
import { changedSources, stampSources, type SourceStamp } from "../agents/source-stamps";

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

export {
  changedSources,
  stampOf,
  stampSources,
  type SourceStamp,
} from "../agents/source-stamps";

export interface LoadedSources<TAgent> {
  agent: TAgent;
  /** Every file the agent load read, so the next compile can tell whether it is stale. */
  sourceFiles: readonly string[];
  /**
   * Stamps taken before the source files were read. When the loader provides these, the
   * reloader keeps them instead of re-stamping after the read: a stamp taken afterwards
   * would describe an edit that the loaded projection never saw, so the stale content
   * would be served until the file changed again (rfcclub/anima#829).
   */
  stamps?: Record<string, SourceStamp | undefined>;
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
        this.state = this.remember(loaded);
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
      this.state = this.remember(loaded);
      this.logReload(changed);
      return this.state.projection;
    });
  }

  private adopt(loaded: LoadedSources<TAgent>): void {
    // An initial agent was loaded before this reloader existed, so its stamps cannot be taken
    // any more. Without loader-supplied stamps, treat them as stale: one extra read on the first
    // join is cheaper than serving text the load never saw (rfcclub/anima#829).
    this.state = {
      projection: this.compose(loaded),
      stamps: loaded.stamps ?? {},
    };
  }

  /**
   * Store a freshly loaded projection together with the stamps that describe what it read.
   * Loader-supplied stamps were taken before the read and are used as-is; only a loader that
   * reports none is stamped here.
   */
  private remember(loaded: LoadedSources<TAgent>): {
    projection: AgentProjection<TAgent, TCompiler>;
    stamps: Record<string, SourceStamp | undefined>;
  } {
    return {
      projection: this.compose(loaded),
      stamps: loaded.stamps ?? stampSources(loaded.sourceFiles),
    };
  }

  private compose(loaded: LoadedSources<TAgent>): AgentProjection<TAgent, TCompiler> {
    return {
      agent: loaded.agent,
      sourceFiles: loaded.sourceFiles,
      ...(loaded.stamps ? { stamps: loaded.stamps } : {}),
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
