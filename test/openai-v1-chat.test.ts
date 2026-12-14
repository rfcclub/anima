import { afterEach, expect, test } from "bun:test";
import { version } from "../package.json";
import type { ProviderDef } from "../src/config/types";
import { OpenAIv1ChatProvider } from "../src/providers/openai-v1-chat";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("OpenCode Go sends stable versioned metadata to a fake server", async () => {
  const received: Headers[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      received.push(request.headers);
      return jsonResponse();
    },
  });

  try {
    const provider = new OpenAIv1ChatProvider(providerDef({
      id: "opencode-go-oai",
      baseUrl: new URL("/v1", server.url).href,
      headers: {
        "User-Agent": "configured-client",
        "X-OpenCode-Session": "configured-session",
        "X-Test-Header": "preserved",
      },
    }));
    const request = {
      agent: "worker",
      mode: "plan" as const,
      model: "deepseek-v4-flash",
      sessionId: " conversation-1 ",
      messages: [{ role: "user" as const, content: "hello" }],
    };
    await provider.query(request);
    await provider.query(request);

    expect(received).toHaveLength(2);
    for (const headers of received) {
      expect(headers.get("user-agent")).toBe(`anima/${version} (worker)`);
      expect(headers.get("x-opencode-session")).toBe("conversation-1");
      expect(headers.get("authorization")).toBe("Bearer test-key");
      expect(headers.get("x-test-header")).toBe("preserved");
    }
  } finally {
    await server.stop(true);
  }
});

test("OpenCode Go injects metadata only for the canonical URL alias", async () => {
  const received: Headers[] = [];
  globalThis.fetch = (async (_input, init = {}) => {
    received.push(new Headers(init.headers));
    return jsonResponse();
  }) as typeof fetch;

  const request = {
    agent: "worker",
    mode: "plan" as const,
    model: "deepseek-v4-flash",
    sessionId: "conversation-1",
    messages: [{ role: "user" as const, content: "hello" }],
  };
  for (const baseUrl of [
    "https://opencode.ai/zen/go/v1",
    "https://opencode.ai/zen/gopher/v1",
    "https://opencode.test/zen/go/v1",
    "https://provider.test/v1",
  ]) {
    const provider = new OpenAIv1ChatProvider(providerDef({ baseUrl, headers: { "User-Agent": "custom-client" } }));
    await provider.query(request);
  }

  expect(received.map((headers) => headers.get("x-opencode-session"))).toEqual(["conversation-1", null, null, null]);
  expect(received.map((headers) => headers.get("user-agent"))).toEqual([
    `anima/${version} (worker)`, "custom-client", "custom-client", "custom-client",
  ]);
});

test("OpenCode Go uses a generic metadata label when the agent label is invalid", async () => {
  let capturedHeaders: Headers | undefined;
  globalThis.fetch = (async (_input, init = {}) => {
    capturedHeaders = new Headers(init.headers);
    return jsonResponse();
  }) as typeof fetch;

  const provider = new OpenAIv1ChatProvider(providerDef({ id: "opencode-go-oai" }));
  await provider.query({
    agent: "worker label",
    mode: "plan",
    model: "deepseek-v4-flash",
    messages: [{ role: "user", content: "hello" }],
  });

  expect(capturedHeaders?.get("user-agent")).toBe(`anima/${version} (agent)`);
  expect(capturedHeaders?.get("x-opencode-session")).toBe("anima:worker label");
});

test.each([
  [401, "unauthorized"],
  [403, "forbidden"],
])("OpenCode Go preserves AUTH_ERROR for %i %s", async (status, message) => {
  globalThis.fetch = (async () => new Response(message, { status })) as unknown as typeof fetch;

  const provider = new OpenAIv1ChatProvider(providerDef({ id: "opencode-go-oai" }));
  await expect(provider.query({
    agent: "worker",
    mode: "plan",
    model: "deepseek-v4-flash",
    messages: [{ role: "user", content: "hello" }],
  })).rejects.toMatchObject({ code: "AUTH_ERROR", message, retryable: false });
});

test("OpenCode Go receives the conversation session header", async () => {
  let capturedHeaders: Headers | undefined;
  globalThis.fetch = (async (_input, init = {}) => {
    capturedHeaders = new Headers(init.headers);
    return jsonResponse();
  }) as typeof fetch;

  const provider = new OpenAIv1ChatProvider(providerDef({ id: "opencode-go-oai", baseUrl: "https://opencode.ai/zen/go/v1" }));
  await provider.query({
    agent: "lena",
    mode: "plan",
    model: "deepseek-v4-flash",
    sessionId: "telegram-session-1",
    messages: [{ role: "user", content: "hello" }],
  });

  expect(capturedHeaders?.get("x-opencode-session")).toBe("telegram-session-1");
});

test("OpenCode Go uses a stable agent fallback when no session is supplied", async () => {
  let capturedHeaders: Headers | undefined;
  globalThis.fetch = (async (_input, init = {}) => {
    capturedHeaders = new Headers(init.headers);
    return jsonResponse();
  }) as typeof fetch;

  const provider = new OpenAIv1ChatProvider(providerDef({ id: "opencode-go-oai" }));
  await provider.query({
    agent: "lena",
    mode: "plan",
    model: "deepseek-v4-flash",
    messages: [{ role: "user", content: "reflection" }],
  });

  expect(capturedHeaders?.get("x-opencode-session")).toBe("anima:lena");
});

test("OpenCode Go does not emit an empty session header", async () => {
  let capturedHeaders: Headers | undefined;
  globalThis.fetch = (async (_input, init = {}) => {
    capturedHeaders = new Headers(init.headers);
    return jsonResponse();
  }) as typeof fetch;

  const provider = new OpenAIv1ChatProvider(providerDef({ id: "opencode-go-oai" }));
  await provider.query({
    agent: "lena",
    mode: "plan",
    model: "deepseek-v4-flash",
    sessionId: "   ",
    messages: [{ role: "user", content: "reflection" }],
  });

  expect(capturedHeaders?.get("x-opencode-session")).toBe("anima:lena");
});

test("other OpenAI-compatible providers do not receive the OpenCode Go header", async () => {
  let capturedHeaders: Headers | undefined;
  globalThis.fetch = (async (_input, init = {}) => {
    capturedHeaders = new Headers(init.headers);
    return jsonResponse();
  }) as typeof fetch;

  const provider = new OpenAIv1ChatProvider(providerDef());
  await provider.query({
    agent: "lena",
    mode: "plan",
    model: "deepseek-v4-flash",
    sessionId: "telegram-session-1",
    messages: [{ role: "user", content: "hello" }],
  });

  expect(capturedHeaders?.get("x-opencode-session")).toBeNull();
});

test("sharedSafe defaults to false when not configured", () => {
  const provider = new OpenAIv1ChatProvider(providerDef());
  expect(provider.sharedSafe).toBe(false);
});

test("sharedSafe is true only when explicitly configured, not implied by protocol compatibility", () => {
  const provider = new OpenAIv1ChatProvider(providerDef({ sharedSafe: true }));
  expect(provider.sharedSafe).toBe(true);
});

// ── stream override + SSE parsing (some providers, e.g. GLM-family gateways,
// reject non-streaming requests with "streaming_required"; the old
// `stream: false` sat AFTER the extraParams spreads so config could never
// turn it on, and query() only ever did response.json() — would break on
// a real SSE body even if stream were enabled.) ────────────────────────────

test("stream defaults to false when no extraParams override it", async () => {
  let capturedBody: Record<string, unknown> | undefined;
  globalThis.fetch = (async (_input, init = {}) => {
    capturedBody = JSON.parse(init.body as string);
    return jsonResponse();
  }) as typeof fetch;

  const provider = new OpenAIv1ChatProvider(providerDef());
  await provider.query({ agent: "lena", mode: "plan", model: "deepseek-v4-flash", messages: [{ role: "user", content: "hi" }] });

  expect(capturedBody?.stream).toBe(false);
});

test("provider-level extraParams.stream can override the default false", async () => {
  let capturedBody: Record<string, unknown> | undefined;
  globalThis.fetch = (async (_input, init = {}) => {
    capturedBody = JSON.parse(init.body as string);
    return sseResponse(['data: {"choices":[{"delta":{"role":"assistant","content":"hi"}}]}\n\n', "data: [DONE]\n\n"]);
  }) as typeof fetch;

  const provider = new OpenAIv1ChatProvider(providerDef({ extraParams: { stream: true } }));
  await provider.query({ agent: "lena", mode: "plan", model: "deepseek-v4-flash", messages: [{ role: "user", content: "hi" }] });

  expect(capturedBody?.stream).toBe(true);
});

test("model-level extraParams.stream also overrides the default false", async () => {
  let capturedBody: Record<string, unknown> | undefined;
  globalThis.fetch = (async (_input, init = {}) => {
    capturedBody = JSON.parse(init.body as string);
    return sseResponse(['data: {"choices":[{"delta":{"role":"assistant","content":"hi"}}]}\n\n', "data: [DONE]\n\n"]);
  }) as typeof fetch;

  const provider = new OpenAIv1ChatProvider(providerDef({ models: [{ id: "deepseek-v4-flash", extraParams: { stream: true } }] }));
  await provider.query({ agent: "lena", mode: "plan", model: "deepseek-v4-flash", messages: [{ role: "user", content: "hi" }] });

  expect(capturedBody?.stream).toBe(true);
});

test("enabling stream also requests stream_options.include_usage so cost tracking keeps working", async () => {
  let capturedBody: Record<string, unknown> | undefined;
  globalThis.fetch = (async (_input, init = {}) => {
    capturedBody = JSON.parse(init.body as string);
    return sseResponse(['data: {"choices":[{"delta":{"role":"assistant","content":"hi"}}]}\n\n', "data: [DONE]\n\n"]);
  }) as typeof fetch;

  const provider = new OpenAIv1ChatProvider(providerDef({ extraParams: { stream: true } }));
  await provider.query({ agent: "lena", mode: "plan", model: "deepseek-v4-flash", messages: [{ role: "user", content: "hi" }] });

  expect(capturedBody?.stream_options).toEqual({ include_usage: true });
});

test("a streamed text response is parsed into the full assembled message", async () => {
  globalThis.fetch = (async (_input?: unknown, _init?: unknown) => sseResponse([
    'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"Hello, "}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"world."},"finish_reason":null}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":3}}\n\n',
    "data: [DONE]\n\n",
  ])) as typeof fetch;

  const provider = new OpenAIv1ChatProvider(providerDef({ extraParams: { stream: true } }));
  const result = await provider.query({ agent: "lena", mode: "plan", model: "deepseek-v4-flash", messages: [{ role: "user", content: "hi" }] });

  expect(result.message.content).toBe("Hello, world.");
  expect(result.usage?.input_tokens).toBe(10);
  expect(result.usage?.output_tokens).toBe(3);
});

test("a streamed tool-call response accumulates argument fragments per tool-call index", async () => {
  globalThis.fetch = (async (_input?: unknown, _init?: unknown) => sseResponse([
    'data: {"choices":[{"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_1","function":{"name":"bash","arguments":""}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"comm"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"and\\":\\"ls\\"}"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
    "data: [DONE]\n\n",
  ])) as typeof fetch;

  const provider = new OpenAIv1ChatProvider(providerDef({ extraParams: { stream: true } }));
  const result = await provider.query({ agent: "lena", mode: "plan", model: "deepseek-v4-flash", messages: [{ role: "user", content: "hi" }] });

  expect(result.tool_calls).toHaveLength(1);
  expect(result.tool_calls?.[0].id).toBe("call_1");
  expect(result.tool_calls?.[0].name).toBe("bash");
  expect(result.tool_calls?.[0].arguments).toBe('{"command":"ls"}');
});

test("an SSE event split across two network reads is reassembled correctly", async () => {
  const full = 'data: {"choices":[{"delta":{"role":"assistant","content":"split across chunks"}}]}\n\n';
  const mid = Math.floor(full.length / 2);
  globalThis.fetch = (async (_input?: unknown, _init?: unknown) => sseResponse([full.slice(0, mid), full.slice(mid), "data: [DONE]\n\n"])) as typeof fetch;

  const provider = new OpenAIv1ChatProvider(providerDef({ extraParams: { stream: true } }));
  const result = await provider.query({ agent: "lena", mode: "plan", model: "deepseek-v4-flash", messages: [{ role: "user", content: "hi" }] });

  expect(result.message.content).toBe("split across chunks");
});

test("a non-streamed request (default) still parses a plain JSON body unchanged", async () => {
  globalThis.fetch = (async (_input?: unknown, _init?: unknown) => jsonResponse()) as typeof fetch;

  const provider = new OpenAIv1ChatProvider(providerDef());
  const result = await provider.query({ agent: "lena", mode: "plan", model: "deepseek-v4-flash", messages: [{ role: "user", content: "hi" }] });

  expect(result.message.content).toBe("ok");
});

// ── per-request reasoning effort ─────────────────────────────────────────────
// A reasoning model spends most of its output budget thinking. The request may
// ask for less, but only when the model's provider entry lists the value, and
// the request value wins over a model-level extraParams default.

function reasoningDef(extra: Record<string, unknown> = {}, efforts: string[] | null = ["minimal", "low", "medium", "high"]): ProviderDef {
  return providerDef({
    models: [{ id: "deepseek-v4-flash", ...(efforts !== null ? { reasoningEfforts: efforts } : {}), ...extra }],
  });
}

async function bodyFor(def: ProviderDef, reasoningEffort?: string): Promise<Record<string, unknown>> {
  let captured: Record<string, unknown> = {};
  globalThis.fetch = (async (_input, init = {}) => {
    captured = JSON.parse(init.body as string);
    return jsonResponse();
  }) as typeof fetch;
  await new OpenAIv1ChatProvider(def).query({
    agent: "lena", mode: "plan", model: "deepseek-v4-flash",
    messages: [{ role: "user", content: "hi" }],
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
  });
  return captured;
}

test("reasoning effort: absent request value leaves the body without reasoning_effort", async () => {
  const body = await bodyFor(reasoningDef());
  expect("reasoning_effort" in body).toBe(false);
});

test("reasoning effort: a listed value is sent as reasoning_effort and max_tokens is untouched", async () => {
  const body = await bodyFor(reasoningDef(), "minimal");
  expect(body.reasoning_effort).toBe("minimal");
  expect("max_tokens" in body).toBe(false);
});

test("reasoning effort: a value the model does not list is not sent and warns once", async () => {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  try {
    const body = await bodyFor(reasoningDef(), "none");
    expect("reasoning_effort" in body).toBe(false);
    expect(warnings.filter((line) => line.includes("reasoning_effort"))).toHaveLength(1);
  } finally {
    console.warn = originalWarn;
  }
});

test("reasoning effort: a model with no allowlist never sends the field", async () => {
  const body = await bodyFor(reasoningDef({}, null), "minimal");
  expect("reasoning_effort" in body).toBe(false);
});

test("reasoning effort: the request value wins over the model extraParams default, which still applies alone", async () => {
  const def = reasoningDef({ extraParams: { reasoning_effort: "low" } });
  expect((await bodyFor(def, "minimal")).reasoning_effort).toBe("minimal");
  expect((await bodyFor(def)).reasoning_effort).toBe("low");
});

test("reasoning effort: an unlisted request value also clears a configured reasoning_effort default", async () => {
  const body = await bodyFor(reasoningDef({ extraParams: { reasoning_effort: "low" } }), "none");
  expect("reasoning_effort" in body).toBe(false);
});

test("reasoning effort: the rejected-value warning is once per turn, and a later turn warns again", async () => {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  globalThis.fetch = (async () => jsonResponse()) as typeof fetch;
  try {
    const provider = new OpenAIv1ChatProvider(reasoningDef());
    const query = (signal: AbortSignal) => provider.query({
      agent: "lena", mode: "plan", model: "deepseek-v4-flash", reasoningEffort: "none", signal,
      messages: [{ role: "user", content: "hi" }],
    });
    const firstTurn = new AbortController().signal;
    await query(firstTurn);
    await query(firstTurn);
    expect(warnings.filter((line) => line.includes("reasoning_effort"))).toHaveLength(1);
    await query(new AbortController().signal);
    expect(warnings.filter((line) => line.includes("reasoning_effort"))).toHaveLength(2);
  } finally {
    console.warn = originalWarn;
  }
});

function providerDef(overrides: Partial<ProviderDef> = {}): ProviderDef {
  return {
    id: "exampleprov",
    label: "Test provider",
    baseUrl: "https://provider.test/v1",
    api: "openai-completions",
    apiKey: "test-key",
    models: [{ id: "deepseek-v4-flash" }],
    ...overrides,
  };
}

function jsonResponse(): Response {
  return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function sseResponse(events: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const event of events) controller.enqueue(encoder.encode(event));
        controller.close();
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream" } },
  );
}
