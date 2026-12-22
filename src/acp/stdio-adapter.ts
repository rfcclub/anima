/**
 * Throwaway Agent Client Protocol (ACP) stdio adapter, for the evaluation in
 * rfcclub/anima#672. It is protocol only: it never reads the substrate, never
 * touches the file system and never runs a turn itself. A host supplies the
 * room-turn behaviour, so the same adapter can be pointed at an ANIMA turn or
 * at a test double.
 *
 * Guarantees that the evaluation depends on:
 * - no client-visible path: the `cwd` a client sends is never used or echoed,
 *   and a `cwd` that names a substrate, secrets or credentials directory is
 *   refused instead of being mapped to anything;
 * - no client file-system or terminal methods: `fs/*` and `terminal/*` are
 *   answered with "method not found", so the client is never told this agent
 *   can read or write local files;
 * - a permission prompt is a request to the client with no default; the host
 *   decides what to do with the answer;
 * - every frame is a projection: only documented ACP fields are forwarded, and
 *   absolute paths in host text are replaced with `<path>`, so nothing private
 *   from a room turn reaches the client;
 * - the client only ever sees adapter-owned opaque ids (`session-1`, `tool-1`,
 *   `option-1`); a host session id, tool-call id or option id never reaches a
 *   frame, so a host that puts a path or a private value in one leaks nothing;
 * - a `session/cancel` settles an outstanding permission prompt with a
 *   `cancelled` outcome and leaves the session usable for the next prompt.
 */

/** One `session/update` payload. The prototype emits text chunks and tool calls. */
export interface AcpSessionUpdate {
  sessionUpdate: string;
  [key: string]: unknown;
}

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: string;
}

export interface AcpPermissionRequest {
  toolCall: { toolCallId: string; title: string; kind?: string; [key: string]: unknown };
  options: AcpPermissionOption[];
}

/**
 * The client's answer to `session/request_permission`. Only an outcome naming an
 * option the adapter offered reaches the host; anything else settles `cancelled`.
 */
export interface AcpPermissionOutcome {
  outcome: { outcome: string; optionId?: string };
}

/** The prompt a client sent, flattened to text. Non-text blocks are dropped. */
export interface AcpTurnRequest {
  sessionId: string;
  prompt: string;
  signal: AbortSignal;
  onUpdate(update: AcpSessionUpdate): void;
  requestPermission(request: AcpPermissionRequest): Promise<AcpPermissionOutcome>;
}

export const ACP_STOP_REASONS = ["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"] as const;

/** A member of ACP's closed `StopReason` union. */
export type AcpStopReason = (typeof ACP_STOP_REASONS)[number];

export interface AcpHost {
  /** Start a session for the one agent this flag names. The client cannot choose the agent. */
  newSession(): Promise<{ sessionId: string }>;
  /**
   * Run one room turn. `stopReason` must already be translated to ACP's
   * `StopReason` union; ANIMA stop reasons belong in the host mapping, not
   * here.
   *
   * A host must not pass its own failure vocabulary through. The adapter
   * cannot distinguish a host failure from host text in this field, so an
   * out-of-union value settles as `refusal` (fail closed, never a clean
   * success). Hosts should still map failures explicitly before returning
   * them. See `host-stop-reason.ts`.
   */
  prompt(request: AcpTurnRequest): Promise<{ stopReason: AcpStopReason }>;
  cancel(sessionId: string): Promise<void> | void;
}

export interface AcpStdioAdapterOptions {
  host: AcpHost;
  /** One JSON-RPC message per line, without the newline. */
  write(line: string): void;
  /** Request ids this adapter sends when it asks the client something. */
  nextRequestId?: () => number;
}

export const ACP_PROTOCOL_VERSION = 1;

const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INVALID_REQUEST = -32600;
const PARSE_ERROR = -32700;
const INTERNAL_ERROR = -32603;

const CANCELLED: AcpPermissionOutcome = { outcome: { outcome: "cancelled" } };

/** Client methods that are refused rather than implemented. */
const REFUSED_CLIENT_METHODS = new Set([
  "fs/read_text_file",
  "fs/write_text_file",
  "terminal/create",
  "terminal/output",
  "terminal/wait_for_exit",
  "terminal/kill",
  "terminal/release",
  "session/load",
]);

/**
 * Path segments that must never be mapped into a session: substrate contents,
 * credentials and the runtime home. A client that asks for one is refused so a
 * harness cannot use the adapter to discover or address them.
 */
const PROTECTED_SEGMENTS = new Set(["substrate", "secrets", "credentials", "providers.d", ".ssh", ".anima", ".config"]);

function protectedSegment(path: string): string | undefined {
  return path.split(/[\\/]+/).find((segment) => PROTECTED_SEGMENTS.has(segment.toLowerCase()));
}

/** The `scheme://` prefix that marks a run as naming a remote resource rather than a local path. */
const SCHEME_URL = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(?![\\/])/;

/**
 * A run that names a path: a token boundary, then an optional scheme and one or
 * more slash-prefixed segments. The boundary is a character that cannot end a
 * path, so a word like "and/or" and a ratio like "3/4" are left alone.
 */
const PATH_RUN = /(?<![\w:/.\\])(?:[A-Za-z][A-Za-z0-9+.-]*:)*(?:[\\/][^\s"'`)\]}>,;]+)+/g;

/**
 * Absolute paths (at a path-start boundary, so URLs, `a/b` and `and/or` are left alone) never reach the client. A room turn can mention its own room
 * directory or a substrate file in text or a tool title; those runs are
 * replaced with `<path>` rather than forwarded.
 *
 * A scheme is part of the run, not a boundary the run steps around. The old
 * lookbehind stopped the match at `:`, so a path written as
 * `source:/Users/…` or `at:/etc/passwd` — every scheme-prefixed form a turn can
 * produce — reached the editor verbatim (rfcclub/anima#1110).
 *
 * One form is kept: a single `scheme://` URL whose scheme is on an allow-list of
 * remote schemes (http, https, ws, wss, ftp, ssh) and whose host is not empty
 * (`https:///etc/passwd` is a path), and whose remainder holds no further
 * `scheme:/` and no absolute path after `?`, `#`, `&`, `=` or `;`, so `https://example.com/docs` is forwarded unchanged.
 * Everything else is redacted: `file:` in all its forms, compound schemes such
 * as `git+file:///…`, and chains such as `jar:file:///…` or `a:b:/etc/passwd`.
 */
const REMOTE_SCHEMES = new Set(["http", "https", "ws", "wss", "ftp", "ssh"]);

/** A second `scheme:` + slash inside the run, as in `jar:file:///…` or `https://h/?u=file:///…`. */
const NESTED_SCHEME = /[A-Za-z][A-Za-z0-9+.-]*:[\\/]/;

/** An absolute path riding in a query or fragment, as in `?next=/Users/…` or `#/Users/…`. */
const EMBEDDED_PATH = /[?#&=;][\\/]/;

function redactPaths(text: string): string {
  return text.replace(PATH_RUN, (run) => {
    const url = SCHEME_URL.exec(run);
    if (url && REMOTE_SCHEMES.has(url[1].toLowerCase()) && !NESTED_SCHEME.test(run.slice(url[0].length)) && !EMBEDDED_PATH.test(run.slice(url[0].length))) return run;
    return "<path>";
  });
}

/**
 * The option kinds ACP defines. An option a host offers with any other kind is
 * not forwarded: the client is only ever shown a choice the protocol names, and
 * the answer it returns is mapped back to the host's own option id.
 */
const PERMISSION_OPTION_KINDS = new Set(["allow_once", "allow_always", "reject_once", "reject_always"]);

/**
 * ACP's closed unions for the remaining host-supplied enumerations. They are
 * allowlists for the same reason as the option kinds: a host string outside the
 * union is host text, not a protocol value, and would otherwise reach the client
 * verbatim (a `kind` naming a path is exactly such a string). A non-member is
 * dropped for `tool_call`, and a non-member stop reason settles the turn as
 * `refusal` rather than being forwarded.
 */
const TOOL_KINDS = new Set([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
]);

const TOOL_CALL_STATUSES = new Set(["pending", "in_progress", "completed", "failed"]);

/**
 * A member of one of the ACP unions above, or `undefined` for host text.
 */
function unionMember(allowed: ReadonlySet<string>, value: unknown): string | undefined {
  return typeof value === "string" && allowed.has(value) ? value : undefined;
}

/**
 * A host stop reason projected to ACP's own union; anything else is `refusal`.
 *
 * This is the leak guard: a host string in the stop-reason position must not
 * reach the client. It fails closed: an unmapped host reason is never reported
 * to the client as a clean `end_turn`.
 */
function stopReason(value: unknown): AcpStopReason {
  return ACP_STOP_REASONS.find((reason) => reason === value) ?? "refusal";
}

/** Prompt content blocks to plain text. Only `text` blocks are used; others are ignored. */
function promptText(blocks: unknown): string | undefined {
  if (!Array.isArray(blocks)) return undefined;
  const parts = blocks
    .map((block) => (block as { type?: unknown; text?: unknown } | null))
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block!.text as string);
  return parts.length > 0 ? parts.join("\n") : undefined;
}

/**
 * The update types the prototype maps, projected to their documented fields.
 * Anything else is dropped: an unknown update must not become a passthrough for
 * whatever the host happened to attach to it.
 */
function projectUpdate(
  update: AcpSessionUpdate,
  toolCallId: (hostId: string) => string,
): AcpSessionUpdate | undefined {
  switch (update.sessionUpdate) {
    case "agent_message_chunk": {
      const content = update.content as { type?: unknown; text?: unknown } | null | undefined;
      if (content?.type !== "text" || typeof content.text !== "string") return undefined;
      return {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: redactPaths(content.text) },
      };
    }
    case "tool_call": {
      const projected: AcpSessionUpdate = {
        sessionUpdate: "tool_call",
        toolCallId: toolCallId(typeof update.toolCallId === "string" ? update.toolCallId : ""),
        title: typeof update.title === "string" ? redactPaths(update.title) : "",
      };
      const kind = unionMember(TOOL_KINDS, update.kind);
      if (kind !== undefined) projected.kind = kind;
      const status = unionMember(TOOL_CALL_STATUSES, update.status);
      if (status !== undefined) projected.status = status;
      return projected;
    }
    default:
      return undefined;
  }
}

/**
 * The permission prompt is projected too: the client sees the tool, not its
 * input, and neither the tool-call id nor an option id reaches it verbatim.
 * Option names are host text, so they go through the same path redaction; the
 * kind must be one ACP defines. The returned map is how an answer is translated
 * back to the host's own option id — the client only ever names `option-N`.
 */
function projectPermission(
  request: AcpPermissionRequest,
  toolCallId: string,
): { request: AcpPermissionRequest; options: Map<string, string> } {
  const toolCall: AcpPermissionRequest["toolCall"] = {
    toolCallId,
    // A host field can be any value, not only the string ACP documents. Guard
    // it as `projectUpdate` guards a tool-call title: `redactPaths` takes a
    // string, so an unguarded one throws out of the turn and the client is
    // never answered. Host text that is not a string is dropped, not forwarded.
    title: typeof request.toolCall.title === "string" ? redactPaths(request.toolCall.title) : "",
  };
  const kind = unionMember(TOOL_KINDS, request.toolCall.kind);
  if (kind !== undefined) toolCall.kind = kind;
  const options = new Map<string, string>();
  const projected: AcpPermissionOption[] = [];
  for (const option of request.options) {
    if (!PERMISSION_OPTION_KINDS.has(option.kind)) continue;
    const optionId = `option-${options.size + 1}`;
    options.set(optionId, option.optionId);
    // Same guard as the title: an option name that is not a string is not host
    // text the client may see, so it becomes empty rather than crashing.
    const name = typeof option.name === "string" ? redactPaths(option.name) : "";
    projected.push({ optionId, name, kind: option.kind });
  }
  return { request: { toolCall, options: projected }, options };
}

/**
 * The client's answer to a permission request, constrained to what was offered.
 *
 * ACP defines exactly two outcomes: `cancelled`, or `selected` with an
 * `optionId` from the request's own `options`. Anything else — an unoffered
 * `optionId`, an outcome the protocol does not define, a malformed result — is
 * settled as `cancelled`, which is never an allow. A client therefore cannot
 * widen the existing policy gate by claiming a choice it was never given.
 */
function permissionAnswer(result: unknown, options: Map<string, string>): AcpPermissionOutcome {
  const outcome = (result as { outcome?: unknown } | null | undefined)?.outcome as
    | { outcome?: unknown; optionId?: unknown }
    | undefined;
  if (outcome?.outcome !== "selected") return CANCELLED;
  if (typeof outcome.optionId !== "string") return CANCELLED;
  const hostOptionId = options.get(outcome.optionId);
  // The client answered with an id this request never offered: it never
  // reaches the host, so it cannot become the host's `allow`.
  return hostOptionId === undefined ? CANCELLED : { outcome: { outcome: "selected", optionId: hostOptionId } };
}

interface PendingPermission {
  settle(outcome: AcpPermissionOutcome): void;
}

interface Session {
  /** The id the client sees. Adapter-owned, so a host id never reaches a frame. */
  id: string;
  /** The host's own session id. It stays on the host side of the seam. */
  hostId: string;
  controller?: AbortController;
  /** Permission prompts the client has not answered yet, settled on cancel. */
  pendingPermissions: Set<PendingPermission>;
  /** Host tool-call ids already projected, so one tool keeps one client id. */
  toolCallIds: Map<string, string>;
}

/** One JSON-RPC message, in or out. Only the fields the prototype uses. */
interface RpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

export class AcpStdioAdapter {
  private readonly host: AcpHost;
  private readonly write: (line: string) => void;
  private readonly nextRequestId: () => number;
  private readonly sessions = new Map<string, Session>();
  private readonly pending = new Map<number | string, (message: RpcMessage) => void>();
  /** Requests still running. `handleLine` never holds a reader on these. */
  private readonly inflight = new Set<Promise<void>>();
  private sessionCount = 0;

  constructor(options: AcpStdioAdapterOptions) {
    this.host = options.host;
    this.write = options.write;
    let requestId = 0;
    this.nextRequestId = options.nextRequestId ?? (() => ++requestId);
  }

  /**
   * Handle one line of client input. A `session/prompt` is accepted and runs in
   * the background, so even a reader that does
   * `for each line: await handleLine(line)` reads the next line — in particular
   * `session/cancel` during a turn, or the answer to a permission prompt.
   * Other requests settle their returned promise once the reply is written.
   * Callers that need to wait for a background turn use `idle()`.
   */
  handleLine(line: string): Promise<void> {
    let message: RpcMessage;
    try {
      message = JSON.parse(line) as RpcMessage;
    } catch {
      this.writeError(null, PARSE_ERROR, "invalid JSON");
      return Promise.resolve();
    }
    if (typeof message !== "object" || message === null) {
      this.writeError(null, INVALID_REQUEST, "invalid request");
      return Promise.resolve();
    }
    // A message without a method is the client answering a request of ours.
    if (message.method === undefined) {
      this.settle(message);
      return Promise.resolve();
    }
    const task = this.handleRequest(message).catch(() => {
      // A failing handler must not end the read loop; the reply, if any, is written already.
    });
    this.inflight.add(task);
    return task.finally(() => {
      this.inflight.delete(task);
    });
  }

  /** Wait until every dispatched request and turn has finished. */
  async idle(): Promise<void> {
    while (this.inflight.size > 0) {
      await Promise.allSettled([...this.inflight]);
    }
  }

  private settle(message: RpcMessage): void {
    if (message.id === undefined || message.id === null) return;
    const resolve = this.pending.get(message.id);
    if (!resolve) return;
    this.pending.delete(message.id);
    resolve(message);
  }

  private async handleRequest(message: RpcMessage): Promise<void> {
    const method = message.method as string;
    const isNotification = message.id === undefined || message.id === null;

    if (REFUSED_CLIENT_METHODS.has(method)) {
      // Never echo params: they can contain the path the client asked about.
      if (!isNotification) this.writeError(message.id ?? null, METHOD_NOT_FOUND, "method not supported");
      return;
    }

    switch (method) {
      case "initialize": {
        this.writeResult(message.id ?? null, {
          protocolVersion: ACP_PROTOCOL_VERSION,
          agentCapabilities: {
            loadSession: false,
            promptCapabilities: { image: false, audio: false, embeddedContext: false },
          },
          authMethods: [],
        });
        return;
      }
      case "authenticate": {
        // The agent identity comes from the flag and its config, never from the client.
        this.writeResult(message.id ?? null, {});
        return;
      }
      case "session/new": {
        await this.newSession(message);
        return;
      }
      case "session/prompt": {
        // A prompt is a turn, not a request/response: accept it now and let it
        // run in the background so a sequential reader can still read the
        // `session/cancel` (or a permission answer) that follows. `idle()`
        // waits for the tracked turn.
        const turn = this.prompt(message).catch(() => {
          // `prompt` writes its own failure response; a throwing writer must
          // not become an unhandled rejection in the read loop.
        });
        this.inflight.add(turn);
        void turn.finally(() => this.inflight.delete(turn));
        return;
      }
      case "session/cancel": {
        await this.cancel(message);
        return;
      }
      default: {
        if (!isNotification) this.writeError(message.id ?? null, METHOD_NOT_FOUND, "method not supported");
      }
    }
  }

  private async newSession(message: RpcMessage): Promise<void> {
    const params = (message.params ?? {}) as { cwd?: unknown; mcpServers?: unknown };
    if (typeof params.cwd === "string") {
      const segment = protectedSegment(params.cwd);
      if (segment !== undefined) {
        // Refuse without naming the segment: the client sent it, we do not repeat it.
        this.writeError(message.id ?? null, INVALID_PARAMS, "working directory not allowed");
        return;
      }
    }
    try {
      const { sessionId: hostId } = await this.host.newSession();
      // The host's id is opaque to the client: the adapter owns the handle it
      // returns, so a host that puts a path in its id still sends none.
      const id = `session-${++this.sessionCount}`;
      this.sessions.set(id, { id, hostId, pendingPermissions: new Set(), toolCallIds: new Map() });
      // `mcpServers` is ignored: the prototype starts no client-supplied servers.
      this.writeResult(message.id ?? null, { sessionId: id });
    } catch {
      this.writeError(message.id ?? null, INTERNAL_ERROR, "session could not be created");
    }
  }

  private async prompt(message: RpcMessage): Promise<void> {
    const id = message.id ?? null;
    const params = (message.params ?? {}) as { sessionId?: unknown; prompt?: unknown };
    const session = typeof params.sessionId === "string" ? this.sessions.get(params.sessionId) : undefined;
    if (!session) {
      this.writeError(id, INVALID_PARAMS, "unknown session");
      return;
    }
    const prompt = promptText(params.prompt);
    if (prompt === undefined) {
      this.writeError(id, INVALID_PARAMS, "a text prompt is required");
      return;
    }
    if (session.controller) {
      this.writeError(id, INVALID_REQUEST, "a turn is already running for this session");
      return;
    }

    const controller = new AbortController();
    session.controller = controller;
    try {
      const { stopReason: hostStopReason } = await this.host.prompt({
        sessionId: session.hostId,
        prompt,
        signal: controller.signal,
        onUpdate: (update) => {
          const projected = projectUpdate(update, (hostId) => this.clientToolCallId(session, hostId));
          if (!projected) return;
          this.writeNotification("session/update", { sessionId: session.id, update: projected });
        },
        requestPermission: (request) => this.requestPermission(session, request),
      });
      // A cancel wins over the host's own answer: a turn runner may observe an
      // aborted signal and still return normally. ACP expects a cancelled turn
      // to settle as `cancelled`, so the abort decides the stop reason here too.
      this.writeResult(id, { stopReason: controller.signal.aborted ? "cancelled" : stopReason(hostStopReason) });
    } catch {
      // A cancelled turn may settle by rejecting: a turn runner that observes
      // an already-aborted signal rejects rather than returning. ACP expects an
      // aborted prompt to settle as `cancelled`, not as an internal error, so
      // the abort is reported as a stop reason. Any other failure stays an error.
      if (controller.signal.aborted) {
        this.writeResult(id, { stopReason: "cancelled" });
      } else {
        this.writeError(id, INTERNAL_ERROR, "the turn failed");
      }
    } finally {
      // Any prompt the client never answered is cancelled with the turn.
      this.cancelPendingPermissions(session);
      session.controller = undefined;
    }
  }

  private async cancel(message: RpcMessage): Promise<void> {
    const params = (message.params ?? {}) as { sessionId?: unknown };
    const session = typeof params.sessionId === "string" ? this.sessions.get(params.sessionId) : undefined;
    if (session) {
      // Settle an outstanding permission prompt first: a turn blocked on the
      // client's answer must not outlive the cancel.
      this.cancelPendingPermissions(session);
      session.controller?.abort();
      // The host cancel is advisory: the abort above already settles the turn.
      // It is fired and forgotten rather than awaited, because a host whose
      // `cancel` never resolves would otherwise keep this request in `inflight`
      // forever, so `idle()` never returns and a reader stalls on shutdown.
      try {
        void Promise.resolve(this.host.cancel(session.hostId)).catch(() => {
          // A failing host cancel must not end the read loop or leave the turn stuck.
        });
      } catch {
        // A host that throws synchronously is ignored for the same reason.
      }
    }
    // `session/cancel` is a notification in ACP and normally carries no id. A
    // client that sends it as a request is waiting for a reply, so answer it:
    // otherwise that client hangs even though the turn was cancelled.
    if (message.id !== undefined && message.id !== null) this.writeResult(message.id, {});
  }

  private cancelPendingPermissions(session: Session): void {
    const outstanding = [...session.pendingPermissions];
    session.pendingPermissions.clear();
    for (const permission of outstanding) permission.settle(CANCELLED);
  }

  /** An adapter-owned tool-call id, stable for one host id within a session. */
  private clientToolCallId(session: Session, hostId: string): string {
    const existing = session.toolCallIds.get(hostId);
    if (existing !== undefined) return existing;
    const id = `tool-${session.toolCallIds.size + 1}`;
    session.toolCallIds.set(hostId, id);
    return id;
  }

  private requestPermission(session: Session, request: AcpPermissionRequest): Promise<AcpPermissionOutcome> {
    // A request that arrives after `session/cancel` would never settle: the
    // cancel already cleared the pending set, so answer `cancelled` here.
    if (session.controller?.signal.aborted) return Promise.resolve(CANCELLED);
    const id = this.nextRequestId();
    const projected = projectPermission(request, this.clientToolCallId(session, request.toolCall.toolCallId));
    // Nothing the client may choose from: do not send an unanswerable request.
    if (projected.request.options.length === 0) return Promise.resolve(CANCELLED);
    return new Promise<AcpPermissionOutcome>((resolve, reject) => {
      const pending: PendingPermission = {
        settle: (outcome) => {
          this.pending.delete(id);
          resolve(outcome);
        },
      };
      session.pendingPermissions.add(pending);
      this.pending.set(id, (message) => {
        session.pendingPermissions.delete(pending);
        this.pending.delete(id);
        // An error answer is a protocol violation, not a decline: fail the turn
        // rather than inventing a `cancelled` outcome the client never sent.
        if (message.error) {
          reject(new Error("the client answered the permission request with an error"));
          return;
        }
        // Only an answer that names an option this request offered is passed
        // through. Anything else — an unoffered `optionId`, an outcome the
        // protocol does not define, a malformed shape — settles as `cancelled`,
        // a non-allow outcome. A client therefore cannot claim an `allow` the
        // existing policy gate never offered.
        resolve(permissionAnswer(message.result, projected.options));
      });
      this.writeNotification("session/request_permission", { sessionId: session.id, ...projected.request }, id);
    });
  }

  private writeResult(id: number | string | null, result: unknown): void {
    this.write(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }

  private writeError(id: number | string | null, code: number, message: string): void {
    this.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
  }

  private writeNotification(method: string, params: unknown, id?: number): void {
    const message = id === undefined
      ? { jsonrpc: "2.0", method, params }
      : { jsonrpc: "2.0", id, method, params };
    this.write(JSON.stringify(message));
  }
}

/** The adapter is off unless the flag names one agent. A path-like value is not an agent. */
export function acpEnabled(env: Record<string, string | undefined>): boolean {
  const agent = env.ANIMA_ACP_AGENT;
  return typeof agent === "string" && /^[a-z0-9][a-z0-9_-]*$/.test(agent);
}
