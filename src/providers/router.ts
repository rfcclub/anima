import type { ModeMap, ModelRef, ProviderDef, ProviderConfig, TaskMode } from "../config/types";
import { ProviderError, type Provider, type ProviderRequest, type ProviderResponse } from "./interface";
import { CircuitBreaker } from "./circuit-breaker";
import { meterProvider, type MeterOptions } from "../cost/meter";
import { OpenAIv1ChatProvider } from "./openai-v1-chat";
import { OpenAIv1ResponseProvider } from "./openai-v1-response";
import type { ProviderRegistry } from "./registry";
import { orderByCost, type BudgetDecision } from "../cost/budget";
import type { ModelPrice } from "../cost/pricing";
import { inPeak, peakLast } from "./peak-windows";

type ProviderFactory = (providerId: string, provider: ProviderDef) => Provider;

interface ModeRouterOptions {
  modeMap?: Partial<ModeMap>;
  createProvider?: ProviderFactory;
  /** Agent's provider config with optional fallback chain. */
  providerConfig?: ProviderConfig;
  /** CircuitBreaker instance (injectable for testing). */
  breaker?: CircuitBreaker;
  /** Where the leaf calls this router makes are recorded (injectable for testing). */
  meter?: MeterOptions;
  /**
   * Daily budget check (anima #30), read before each query that names an agent. Over the cap the
   * query runs only on the models the owner listed in `downgradeTo` (cheapest first, within its own
   * route), or is refused until the owner approves more budget.
   */
  budget?: { check(agentId: string): BudgetDecision | Promise<BudgetDecision> };
  /** Price lookup used to rank models for a downgrade (injectable for testing). Default: the pricing table. */
  priceOf?: (provider: string, model: string) => ModelPrice;
  /** Clock in epoch milliseconds, used to tell whether a model is in its peak window (injectable for testing). */
  now?: () => number;
}

const FALLBACK_CODES = new Set(["RATE_LIMITED", "QUOTA_EXHAUSTED", "SERVER_ERROR", "TIMEOUT"]);

/** A resolved entry in the fallback chain — provider + model + retry count. */
interface ChainEntry {
  ref: ModelRef;
  retry: number;
}

export class ModeRouter {
  private readonly agentModeMap?: Partial<ModeMap>;
  private readonly createProvider: ProviderFactory;
  private readonly providerCache = new Map<string, Provider>();
  private readonly breaker: CircuitBreaker;
  private readonly agentProviderConfig?: ProviderConfig;
  private readonly meterOptions?: MeterOptions;
  private readonly budget?: ModeRouterOptions["budget"];
  private readonly priceOf?: ModeRouterOptions["priceOf"];
  private readonly now: () => number;

  constructor(
    private readonly registry: ProviderRegistry,
    private readonly modeMap: ModeMap,
    options: ModeRouterOptions = {},
  ) {
    this.agentModeMap = options.modeMap;
    this.createProvider = options.createProvider ?? defaultProviderFactory;
    this.agentProviderConfig = options.providerConfig;
    this.breaker = options.breaker ?? new CircuitBreaker();
    this.meterOptions = options.meter;
    this.budget = options.budget;
    this.priceOf = options.priceOf;
    this.now = options.now ?? Date.now;
  }

  resolve(mode: TaskMode): ModelRef[] {
    return this.agentModeMap?.[mode] ?? this.modeMap[mode];
  }

  /** Build the ordered chain of providers to try from the agent's fallback config. */
  private buildChain(): ChainEntry[] {
    const cfg = this.agentProviderConfig;
    if (!cfg?.model || !cfg?.type) return [];

    const chain: ChainEntry[] = [
      {
        ref: `${cfg.model}@${cfg.type}` as ModelRef,
        retry: cfg.retry ?? 3,
      },
    ];

    for (const fb of cfg.fallback ?? []) {
      chain.push({
        ref: `${fb.model}@${fb.type}` as ModelRef,
        retry: fb.retry ?? (chain.length === 1 ? 2 : 1),
      });
    }

    return chain;
  }

  async query(req: ProviderRequest, mode: TaskMode): Promise<ProviderResponse> {
    req.signal?.throwIfAborted();
    const chain = this.buildChain();

    const allowed = await this.budgetRoute(req);
    req.signal?.throwIfAborted();

    // If agent has a fallback config, use that chain. Otherwise use modeMap resolution.
    if (chain.length > 0) {
      const route = allowed ? this.approvedCheapestFirst(req, chain, (entry) => entry.ref, allowed) : chain;
      return this.queryChain(req, this.peakLast(route, (entry) => entry.ref));
    }

    const refs = this.resolve(mode);
    const route = allowed ? this.approvedCheapestFirst(req, refs, (ref) => ref, allowed) : refs;
    return this.queryModeMap(req, this.peakLast(route, (ref) => ref));
  }

  /** Entries whose model is in a peak window move behind the others; nothing is dropped. */
  private peakLast<T>(route: T[], refOf: (entry: T) => ModelRef): T[] {
    const nowMs = this.now();
    return peakLast(route, (entry) => {
      try {
        return inPeak(this.registry.resolve(refOf(entry)).model.peakWindows, nowMs);
      } catch {
        return false; // An unresolvable ref keeps its place; the query loop reports it as before.
      }
    });
  }

  /**
   * The daily budget check for the requesting agent. Undefined means the usual route. Over the cap
   * with `downgrade`, the models the owner listed in `downgradeTo`; over the cap with `request` or
   * `pause`, the call is refused, so the agent spends nothing more until the owner approves more
   * budget or the day ends.
   */
  private async budgetRoute(req: ProviderRequest): Promise<Set<string> | undefined> {
    if (!this.budget || !req.agent) return undefined;
    const decision = await this.budget.check(req.agent);
    if (decision.state !== "exceeded") return undefined;
    if (decision.action === "downgrade" && decision.downgradeTo?.length) return new Set(decision.downgradeTo);
    throw new ProviderError("QUOTA_EXHAUSTED", "router", `${req.agent} reached its daily budget cap; waiting for the owner to approve more`);
  }

  /**
   * The request's own route cut to the models the owner approved for a downgrade, cheapest first,
   * the rest of them behind it as fallback. Only models this request could already use are kept, so a
   * downgrade never reaches a provider outside the route. When none of the route's models is
   * approved, the call is refused rather than run on a model nobody vouched for.
   */
  private approvedCheapestFirst<T>(req: ProviderRequest, route: T[], refOf: (entry: T) => ModelRef, allowed: Set<string>): T[] {
    const resolved: Array<{ entry: T; provider: string; model: string }> = [];
    for (const entry of route) {
      if (!allowed.has(refOf(entry))) continue;
      try {
        const { provider, model } = this.registry.resolve(refOf(entry));
        resolved.push({ entry, provider: provider.id, model: model.id });
      } catch {
        // A ref the registry cannot resolve is not a candidate.
      }
    }
    const ordered = orderByCost(resolved, this.priceOf).map((c) => c.entry);
    if (ordered.length === 0) {
      throw new ProviderError("QUOTA_EXHAUSTED", "router", `${req.agent} reached its daily budget cap and no model in this route is listed in downgradeTo`);
    }
    console.log(`[budget] ${req.agent} is over its daily cap; using the approved model ${refOf(ordered[0]!)} first`);
    return ordered;
  }

  /** Query using the agent's fallback chain (retry + breaker). */
  private async queryChain(req: ProviderRequest, chain: ChainEntry[]): Promise<ProviderResponse> {
    const errors: FailureNote[] = [];

    for (const entry of chain) {
      req.signal?.throwIfAborted();
      const { provider, model } = this.registry.resolve(entry.ref);

      // Check breaker — skip if OPEN
      if (await this.breaker.isOpen(provider.id)) {
        console.log(`[breaker] ${provider.id} is OPEN, skipping to fallback`);
        errors.push({ ref: entry.ref, code: "SERVER_ERROR", message: `provider ${provider.id} breaker open` });
        continue;
      }

      const wasHalfOpen = await this.breaker.isHalfOpen(provider.id);

      // Retry loop
      let lastError: ProviderError | undefined;
      for (let attempt = 1; attempt <= entry.retry; attempt++) {
        try {
          req.signal?.throwIfAborted();
          const result = await this.providerFor(provider).query({
            ...req,
            model: model.id,
          });
          req.signal?.throwIfAborted();
          if (isAsyncGenerator(result)) {
            throw new ProviderError("SERVER_ERROR", provider.id, "streaming provider responses are not supported by ModeRouter");
          }

          // Success: close breaker if it was half-open, or if an earlier model on
          // this provider failed and this model answered (a same-provider fallback
          // must not trip the shared breaker on the next query; PR #101 review).
          if (wasHalfOpen) {
            this.breaker.recordSuccess(provider.id);
            console.log(`[breaker] ${provider.id} half-open → closed`);
          } else {
            await this.breaker.recordModelSuccess(provider.id, req.signal);
          }
          req.signal?.throwIfAborted();
          return result;
        } catch (error) {
          req.signal?.throwIfAborted();
          if (error instanceof ProviderError) {
            lastError = error;
            if (error.code === "AUTH_ERROR") {
              // Auth errors are non-retryable, skip this provider entirely
              break;
            }
            if (FALLBACK_CODES.has(error.code)) {
              // Will retry if attempts remain
              continue;
            }
            throw error; // Unknown error, don't swallow
          }
          throw error;
        }
      }

      // All retries exhausted (or auth error)
      if (lastError) {
        req.signal?.throwIfAborted();
        errors.push({ ref: entry.ref, code: lastError.code, message: lastError.message, retryAfterMs: lastError.retryAfterMs });

        // Open breaker if retries exhausted on transient errors
        if (lastError.code !== "AUTH_ERROR") {
          const prevState = (await this.breaker.getState(provider.id))?.state;
          req.signal?.throwIfAborted();
          this.breaker.recordFailure(provider.id);
          const newState = (await this.breaker.getState(provider.id))?.state;
          if (prevState !== "open" && newState === "open") {
            console.log(`[breaker] ${provider.id} opened (${(await this.breaker.getState(provider.id))?.failureCount} failures)`);
          }
        }
      }
    }

    req.signal?.throwIfAborted();
    const trail = errors.map((e) => `${e.ref}: ${e.code} — ${e.message}`).join("; ");
    // Every entry refused the credentials: say so, so callers do not treat a revoked key as an outage.
    const code = errors.length > 0 && errors.every((e) => e.code === "AUTH_ERROR") ? "AUTH_ERROR" : "SERVER_ERROR";
    throw exhaustedError(code, errors, trail, longestWait(errors));
  }

  /** Existing modeMap-based query (backward compatible — agents without fallback), over the given refs. */
  private async queryModeMap(req: ProviderRequest, refs: ModelRef[]): Promise<ProviderResponse> {
    const skippedProviders = new Set<string>();
    const providerErrors: FailureNote[] = [];

    for (const ref of refs) {
      req.signal?.throwIfAborted();
      const { provider, model } = this.registry.resolve(ref);

      // Breaker check for modeMap fallback too
      if (await this.breaker.isOpen(provider.id)) {
        console.log(`[breaker] ${provider.id} is OPEN, skipping to fallback`);
        providerErrors.push({ ref, code: "SERVER_ERROR", message: `provider ${provider.id} breaker open` });
        continue;
      }

      if (skippedProviders.has(provider.id)) {
        providerErrors.push({ ref, code: "AUTH_ERROR", message: `provider ${provider.id} skipped (auth error on earlier model)` });
        continue;
      }

      try {
        req.signal?.throwIfAborted();
        const result = await this.providerFor(provider).query({
          ...req,
          model: model.id,
        });
        req.signal?.throwIfAborted();
        if (isAsyncGenerator(result)) {
          throw new ProviderError("SERVER_ERROR", provider.id, "streaming provider responses are not supported by ModeRouter");
        }
        return result;
      } catch (error) {
        req.signal?.throwIfAborted();
        if (error instanceof ProviderError && error.code === "AUTH_ERROR") {
          skippedProviders.add(provider.id);
          providerErrors.push({ ref, code: error.code, message: error.message });
          continue;
        }
        if (error instanceof ProviderError && FALLBACK_CODES.has(error.code)) {
          providerErrors.push({ ref, code: error.code, message: error.message, retryAfterMs: error.retryAfterMs });
          this.breaker.recordFailure(provider.id);
          continue;
        }
        throw error;
      }
    }

    req.signal?.throwIfAborted();
    const trail = providerErrors.map((e) => `${e.ref}: ${e.code} — ${e.message}`).join("; ");
    throw exhaustedError("SERVER_ERROR", providerErrors, trail, longestWait(providerErrors));
  }

  private providerFor(provider: ProviderDef): Provider {
    const cached = this.providerCache.get(provider.id);
    if (cached) {
      return cached;
    }

    // Each attempt is its own metered leaf call; the router records nothing itself.
    const instance = meterProvider(this.createProvider(provider.id, provider), this.meterOptions);
    this.providerCache.set(provider.id, instance);
    return instance;
  }
}

type FailureNote = { ref: string; code: string; message: string; retryAfterMs?: number };

function longestWait(errors: FailureNote[]): number | undefined {
  const waits = errors.flatMap((e) => (e.retryAfterMs === undefined ? [] : [e.retryAfterMs]));
  return waits.length > 0 ? Math.max(...waits) : undefined;
}

/** The error for a chain that ran out. When every entry was rate limited it stays `RATE_LIMITED` (HTTP 429) and keeps the longest `Retry-After`. */
function exhaustedError(code: ProviderError["code"], errors: FailureNote[], trail: string, retryAfterMs?: number): ProviderError {
  const message = `all providers exhausted. tried: ${trail}`;
  if (errors.length > 0 && errors.every((e) => e.code === "RATE_LIMITED")) {
    return new ProviderError("RATE_LIMITED", "router", message, 429, retryAfterMs);
  }
  return new ProviderError(code, "router", message);
}

function defaultProviderFactory(providerId: string, provider: ProviderDef): Provider {
  if (provider.api === "openai-completions" || provider.api === "anthropic-messages") {
    return new OpenAIv1ChatProvider(provider);
  }
  if (provider.api === "openai-responses") {
    return new OpenAIv1ResponseProvider(provider);
  }
  throw new Error(`provider factory not configured for ${providerId}`);
}

function isAsyncGenerator(value: unknown): value is AsyncGenerator<unknown> {
  return typeof (value as AsyncGenerator<unknown>)?.[Symbol.asyncIterator] === "function";
}
