/**
 * Loopback-only scorer adapter for a Spotlight-compatible endpoint (rfcclub/anima#1090).
 * It never falls back to a cloud endpoint, never logs payloads, and sends only its own local bearer secret,
 * never a provider credential.
 *
 * No gdp-wired law: this adapter keeps no state. The loopback check is a pure per-call URL validation and the
 * timeout is a per-request abort. There is no budget, lease, queue or state machine to prove.
 */
import type { ScoreRequest, ToolOutputScorer } from "./scorer";
import {
  SpotlightWireError,
  validateSpotlightResponse,
  type SpotlightRequest,
} from "./spotlight-wire";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export interface SpotlightClientOptions {
  /** Base URL such as http://127.0.0.1:8099. Must be loopback. */
  baseUrl: string;
  model: string;
  /** Bearer secret for the local endpoint only. Never a provider key. */
  localSecret?: string;
  thinking?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export function assertLoopbackUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("spotlight base URL is not a valid URL");
  }
  if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error("spotlight endpoint must be http on a loopback host");
  }
  return url;
}

export function createSpotlightScorer(
  options: SpotlightClientOptions,
): ToolOutputScorer {
  const base = assertLoopbackUrl(options.baseUrl);
  const endpoint = new URL("/v1/spotlight", base);
  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 2000;
  return {
    name: `spotlight:${options.model}`,
    async score({ intent, probe, items, signal }: ScoreRequest) {
      const body: SpotlightRequest = {
        model: options.model,
        state: { intent },
        source: "tool_output",
        items,
        questions: { line: { probe } },
        ...(options.thinking ? { thinking: options.thinking } : {}),
      };
      // Bun lacks AbortSignal.timeout/any, so combine with a plain AbortController.
      const controller = new AbortController();
      const abort = () => controller.abort();
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
      const timer = setTimeout(abort, timeoutMs);
      try {
        const response = await doFetch(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(options.localSecret
              ? { authorization: `Bearer ${options.localSecret}` }
              : {}),
          },
          body: JSON.stringify(body),
          signal: controller.signal,
          redirect: "error",
        });
        if (!response.ok)
          throw new SpotlightWireError(`endpoint answered ${response.status}`);
        const parsed = validateSpotlightResponse(body, await response.json());
        return parsed.answers.line!.scores;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      }
    },
  };
}
