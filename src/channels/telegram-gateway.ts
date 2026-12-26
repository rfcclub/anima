import { createHash, timingSafeEqual } from "node:crypto";
import type { MemoryAdapter } from "../memory/adapter";
import type { SessionStore } from "../memory/session-store";
import type { ThreadStore } from "../memory/thread-store";
import { TelegramSessionStore, type TelegramSessionChannel, type TelegramSessionOptions } from "./telegram-session";
import { ChatBackgroundJobRegistry, formatBackgroundJobOutput, type BackgroundJobBatch } from "./background-jobs";
import type { Provider } from "../providers/interface";
import {
  channelActionReceipt,
  classifyIngress,
  parseOwnerSenderIds,
  singleLineLabel,
  type IngressContentOrigin,
  type IngressTrustDecision,
} from "./ingress-trust";
import type { IngressEnvelope } from "./telegram-session";

const TELEGRAM_API = "https://api.telegram.org";

type LogFn = (level: "info" | "error", msg: string, fields?: Record<string, unknown>) => void;

export interface TelegramBackgroundCommandsConfig {
  enabled: boolean;
  thresholdMs?: number;
  maxJobsPerChat?: number;
  batchWindowMs?: number;
}

export interface TelegramGatewayOptions {
  botToken: string;
  webhookSecret: string;
  webhookUrl?: string;
  /** Use long-polling (getUpdates) instead of webhooks. Default: false. */
  polling?: boolean;
  roomsDir?: string;
  memoryAdapter?: MemoryAdapter;
  sessionStore?: SessionStore;
  threadStore?: ThreadStore;
  log?: LogFn;
  /** Session-end callback for cross-session memory persistence. */
  onEnd?: (sessionId: string, agent: string) => Promise<void>;
  /** Pin this gateway to a specific agent. Overrides ANIMA_DEFAULT_AGENT env. */
  defaultAgent?: string;
  /** If non-empty, only process messages from these chat IDs. */
  allowedChatIds?: string[];
  /**
   * Owner allowlist of authenticated sender ids (trust mode). Defaults to
   * ANIMA_TELEGRAM_OWNER_SENDER_IDS. Empty disables trust mode: every sender
   * keeps the untrusted frame.
   */
  ownerSenderIds?: string[];
  /**
   * Called for each authenticated owner activity: a message from an allowlisted sender (not forwarded content) or a
   * button press by one. Agent output, background job results and other senders never reach it, and it is never
   * called while the owner allowlist is empty. Unset by default (#1343).
   */
  onOwnerActivity?: (event: { chatId: string; senderId: string; kind: "message" | "callback" }) => void;
  /**
   * Test seam: the channel a meeting session talks to. Production leaves this unset and
   * the session builds the real TelegramChannel.
   */
  sessionChannel?: TelegramSessionChannel;
  /** Test seam: extra session options (lifecycle, channel). Production leaves this unset. */
  sessionOptions?: Partial<TelegramSessionOptions>;
  /** Opt-in background execution for slow bash commands in Telegram chats (#941). Off by default. */
  backgroundCommands?: TelegramBackgroundCommandsConfig;
  /** Optional provider forwarded into default TelegramChannel instances. */
  provider?: Provider;
}

export type InlineKeyboard = Array<Array<{ text: string; callback_data: string }>>;

type CallbackHandler = (chatId: string, data: string, messageId: number, callbackId: string) => Promise<string | null>;

interface TelegramApiResponse {
  ok: boolean;
  result?: { message_id?: number };
}

interface TelegramForwardOrigin {
  type: "user" | "hidden_user" | "chat" | "channel";
  sender_user?: { id: number };
  sender_user_name?: string;
  sender_chat?: { id: number };
  chat?: { id: number };
  title?: string;
}

interface TelegramMessage {
  message_id: number;
  from?: { id: number; first_name: string; username?: string };
  chat: { id: number; type: string };
  text?: string;
  /** Bot API 7.0+: where forwarded content came from. */
  forward_origin?: TelegramForwardOrigin;
  /** Legacy forward fields still sent by older clients. */
  forward_from?: { id: number };
  forward_from_chat?: { id: number };
  forward_sender_name?: string;
  /** Bot API 7.0+: text the sender quoted in a reply. */
  quote?: { text: string };
}

interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: {
    id: string;
    from: { id: number; first_name: string; username?: string };
    message?: { message_id: number; chat: { id: number; type: string }; text?: string };
    data?: string;
  };
}

type ChatQueueItem =
  | ({ kind?: "message"; text: string; userId: string; replyTo?: number } & IngressEnvelope)
  | { kind: "background-job-result"; targetAgent: string; backgroundJobOutput: string };

function formatCancelledNotice(count: number, shutdown = false): string {
  const noun = count === 1 ? "1 background command was" : `${count} background commands were`;
  return shutdown
    ? `${noun} stopped because the server is shutting down.`
    : `${noun} stopped because the session ended.`;
}

export class TelegramGateway {
  private readonly botToken: string;
  private readonly webhookSecret: string;
  private readonly webhookUrl?: string;
  private readonly polling: boolean;
  private readonly sessionStore: TelegramSessionStore;
  private readonly sessionOptions: TelegramSessionOptions;
  private readonly backgroundJobs?: ChatBackgroundJobRegistry;
  private readonly log: LogFn;
  private readonly allowedChatIds: Set<string>;
  private readonly onOwnerActivity?: (event: { chatId: string; senderId: string; kind: "message" | "callback" }) => void;
  private readonly processedUpdateIds = new Set<number>();
  /** Per-chat message queue + active processor so users can send continuous messages while an agent thinks. */
  private readonly chatQueues = new Map<string, ChatQueueItem[]>();
  private readonly chatProcessors = new Map<string, Promise<void>>();
  private pollingAbort?: AbortController;
  private lastUpdateId = 0;
  private stopped = false;

  constructor(options: TelegramGatewayOptions) {
    this.botToken = options.botToken;
    this.webhookSecret = options.webhookSecret;
    this.webhookUrl = options.webhookUrl;
    this.polling = options.polling ?? false;
    this.allowedChatIds = new Set(options.allowedChatIds ?? []);
    this.onOwnerActivity = options.onOwnerActivity;
    this.log = options.log ?? (() => {});
    if (options.backgroundCommands?.enabled) {
      this.backgroundJobs = new ChatBackgroundJobRegistry({
        thresholdMs: options.backgroundCommands.thresholdMs,
        maxJobsPerChat: options.backgroundCommands.maxJobsPerChat,
        batchWindowMs: options.backgroundCommands.batchWindowMs,
        onBatchComplete: (batch) => this.enqueueBackgroundJobResult(batch),
      });
    }
    this.sessionOptions = {
      roomsDir: options.roomsDir,
      provider: options.provider,
      memoryAdapter: options.memoryAdapter,
      sessionStore: options.sessionStore,
      threadStore: options.threadStore,
      log: this.log,
      onEnd: options.onEnd,
      defaultAgent: options.defaultAgent ?? Bun.env.ANIMA_DEFAULT_AGENT,
      ownerSenderIds: options.ownerSenderIds ?? parseOwnerSenderIds(Bun.env.ANIMA_TELEGRAM_OWNER_SENDER_IDS),
      ...(this.backgroundJobs ? {
        backgroundJobs: this.backgroundJobs,
        onBackgroundJobsCancelled: async (chatId, count) => {
          await this.sendMessage(chatId, formatCancelledNotice(count, false));
        },
      } : {}),
      ...(options.sessionChannel ? { channel: options.sessionChannel } : {}),
      ...options.sessionOptions,
    };
    this.sessionStore = new TelegramSessionStore(this.log);
  }

  /** Number of active background jobs managed by this gateway (optionally scoped to one chat). */
  backgroundJobCount(chatId?: string): number {
    return this.backgroundJobs?.activeCount(chatId) ?? 0;
  }

  /** Start the gateway: webhook registration or polling. Called once on startup. */
  async start(): Promise<void> {
    if (this.polling) {
      this.startPolling();
      return;
    }
    await this.registerWebhook();
  }

  /** Register the webhook with Telegram. Called once on startup. */
  async registerWebhook(): Promise<void> {
    if (!this.webhookUrl) {
      this.log("info", "telegram webhook URL not configured — skipping registration", { type: "telegram_webhook_skip" });
      return;
    }

    try {
      const resp = await fetch(`${TELEGRAM_API}/bot${this.botToken}/setWebhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: this.webhookUrl,
          secret_token: this.webhookSecret,
          drop_pending_updates: false,
        }),
      });

      const data = await resp.json() as TelegramApiResponse;
      if (!data.ok) {
        this.log("error", "telegram setWebhook failed", {
          type: "telegram_webhook_error",
          error: JSON.stringify(data),
        });
      } else {
        this.log("info", "telegram webhook registered", {
          type: "telegram_webhook_registered",
          url: this.webhookUrl,
        });
      }
    } catch (err) {
      this.log("error", "telegram setWebhook network error", {
        type: "telegram_webhook_network_error",
        error: String(err),
      });
    }
  }

  /** Validate the webhook secret token. Constant time: both sides are hashed to a fixed length first, so
   *  neither the bytes nor the length of the configured secret leak through timing. */
  validateSecret(req: Request): boolean {
    const header = req.headers.get("x-telegram-bot-api-secret-token");
    if (header === null) return false;
    const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();
    return timingSafeEqual(digest(header), digest(this.webhookSecret));
  }

  /** Handle an incoming webhook request from Telegram. */
  async handleWebhook(req: Request): Promise<Response> {
    if (!this.validateSecret(req)) {
      this.log("error", "telegram webhook — invalid secret", { type: "telegram_invalid_secret" });
      return new Response("unauthorized", { status: 401 });
    }

    let body: TelegramUpdate;
    try {
      body = await req.json() as TelegramUpdate;
    } catch {
      return new Response("invalid body", { status: 400 });
    }

    // Handle callback queries (inline keyboard button presses)
    if (body.callback_query) {
      void this.handleCallbackQuery(body.callback_query);
      return new Response("ok");
    }

    const msg = body.message;
    if (!msg?.text) {
      return new Response("ok"); // no text — ignore (sticker, photo, etc.)
    }

    // Deduplicate retried updates
    if (body.update_id && this.processedUpdateIds.has(body.update_id)) {
      return new Response("ok");
    }
    if (body.update_id) this.processedUpdateIds.add(body.update_id);

    const chatId = String(msg.chat.id);
    if (this.allowedChatIds.size > 0 && !this.allowedChatIds.has(chatId)) {
      return new Response("ok");
    }
    const userId = String(msg.from?.id ?? "unknown");
    const text = msg.text;
    const messageId = msg.message_id;
    this.noteOwnerMessage(chatId, msg);

    // Return 200 immediately so Telegram doesn't retry — queue and process async.
    // Structured provenance (forward/quote) and the update id travel with the message
    // so trust is decided from channel metadata, never from the body.
    this.enqueueMessage(chatId, text, userId, messageId, {
      messageId: String(messageId),
      origin: telegramContentOrigin(msg),
      updateId: body.update_id,
    });

    return new Response("ok");
  }

  /**
   * Reports an authenticated owner message to the owner-activity hook. Trust comes from the channel's own sender id
   * and structured provenance, as for every other ingress decision: a sender off the allowlist, a forwarded update
   * and an empty allowlist never count. Hook failures never reach the chat.
   */
  private noteOwnerMessage(chatId: string, msg: TelegramMessage): void {
    if (!this.onOwnerActivity) return;
    const ownerSenderIds = this.sessionOptions.ownerSenderIds ?? [];
    if (ownerSenderIds.length === 0 || msg.from === undefined) return;
    const decision = classifyIngress({
      channel: "telegram",
      senderId: String(msg.from.id),
      ownerSenderIds,
      addressedTo: true,
      origin: telegramContentOrigin(msg),
    });
    if (decision.trust !== "owner") return;
    this.reportOwnerActivity({ chatId, senderId: decision.senderId, kind: "message" });
  }

  private reportOwnerActivity(event: { chatId: string; senderId: string; kind: "message" | "callback" }): void {
    try {
      this.onOwnerActivity?.(event);
    } catch (err) {
      this.log("error", "owner activity hook failed", { type: "owner_activity_hook_error", chatId: event.chatId, error: String(err) });
    }
  }

  /** Enqueue a message for a chat and start a drainer if none is running. */
  private enqueueMessage(
    chatId: string,
    text: string,
    userId: string,
    replyTo?: number,
    envelope: IngressEnvelope = {},
  ): void {
    if (this.stopped) return;
    this.pushQueueItem(chatId, { kind: "message", text, userId, replyTo, ...envelope });
  }

  /** Enqueue a coalesced background job batch so it runs only when no turn is active for this chat. */
  private enqueueBackgroundJobResult(batch: BackgroundJobBatch): void {
    if (this.stopped) return;
    this.pushQueueItem(batch.chatId, {
      kind: "background-job-result",
      targetAgent: batch.agent,
      backgroundJobOutput: formatBackgroundJobOutput(batch.jobs),
    });
  }

  private pushQueueItem(chatId: string, item: ChatQueueItem): void {
    if (!this.chatQueues.has(chatId)) {
      this.chatQueues.set(chatId, []);
    }
    this.chatQueues.get(chatId)!.push(item);

    if (this.chatProcessors.has(chatId)) {
      return; // drainer already running, it will pick up the new item
    }

    const processor = this.drainChatQueue(chatId).finally(() => {
      this.chatProcessors.delete(chatId);
    });
    this.chatProcessors.set(chatId, processor);
  }

  /** Process all queued messages for a chat sequentially. */
  private async drainChatQueue(chatId: string): Promise<void> {
    const queue = this.chatQueues.get(chatId);
    if (!queue) return;

    while (queue.length > 0 && !this.stopped) {
      const item = queue.shift()!;
      try {
        const session = this.sessionStore.getOrCreate(chatId, this.sessionOptions);
        if (item.kind === "background-job-result") {
          const result = await session.processBackgroundJobResult(item.targetAgent, item.backgroundJobOutput);
          if (!this.stopped && result.reply) {
            await this.sendMessage(chatId, result.reply);
          }
          continue;
        }
        const result = await session.process(item.text, item.userId, {
          messageId: item.messageId,
          updateId: item.updateId,
          origin: item.origin,
        });
        if (!this.stopped && result.reply) {
          await this.sendMessage(chatId, result.reply, { replyTo: item.replyTo, inlineKeyboard: result.inlineKeyboard });
        }
      } catch (err) {
        this.log("error", "telegram message processing error", {
          type: "telegram_process_error",
          chatId,
          error: String(err),
        });
      }
    }
  }

  /** Start long-polling loop. Call once on startup when webhook URL is not available. */
  startPolling(): void {
    if (this.pollingAbort) return; // already running
    this.pollingAbort = new AbortController();
    const signal = this.pollingAbort.signal;

    // Delete any existing webhook so updates come via getUpdates
    fetch(`${TELEGRAM_API}/bot${this.botToken}/deleteWebhook?drop_pending_updates=false`)
      .then(() => this.log("info", "telegram polling started", { type: "telegram_polling_start" }))
      .catch(() => {});

    const poll = async () => {
      while (!signal.aborted) {
        try {
          const url = `${TELEGRAM_API}/bot${this.botToken}/getUpdates?offset=${this.lastUpdateId + 1}&timeout=5&allowed_updates=["message"]`;
          const resp = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
          const data = await resp.json() as { ok: boolean; result?: TelegramUpdate[] };

          if (!data.ok) {
            const errData = data as { error_code?: number; description?: string };
            if (errData.error_code === 409) {
              // Another getUpdates is active — wait for it to expire (30s timeout + buffer)
              this.log("info", "telegram poll 409 conflict, waiting 35s for old connection to expire", { type: "telegram_poll_conflict", tokenSuffix: this.botToken.slice(-8) });
              await sleep(35_000);
            } else {
              await sleep(2000);
            }
            continue;
          }
          if (data.ok && data.result) {
            for (const update of data.result) {
              this.lastUpdateId = Math.max(this.lastUpdateId, update.update_id);

              // Handle callback queries (inline keyboard presses)
              if (update.callback_query) {
                void this.handleCallbackQuery(update.callback_query);
                continue;
              }

              const msg = update.message;
              if (!msg?.text) continue;

              const chatId = String(msg.chat.id);
              if (this.allowedChatIds.size > 0 && !this.allowedChatIds.has(chatId)) continue;
              const userId = String(msg.from?.id ?? "unknown");
              const replyTo = msg.message_id;
              this.noteOwnerMessage(chatId, msg);
              // Queue message per chat so the poll loop is never blocked by a slow agent.
              // Messages in the same chat are processed sequentially to preserve order.
              this.enqueueMessage(chatId, msg.text, userId, replyTo, {
                messageId: String(msg.message_id),
                origin: telegramContentOrigin(msg),
                updateId: update.update_id,
              });
            }
          }
        } catch (err) {
          if (signal.aborted) break;
          // Network errors are expected occasionally — just retry
          await sleep(2000);
        }
      }
    };

    poll().catch(() => {});
  }

  /** Stop the polling loop. */
  stopPolling(): void {
    this.pollingAbort?.abort();
    this.pollingAbort = undefined;
  }

  /** Stop polling, cancel all active background jobs, wait for exit and queued processors, and notify each affected chat once. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.stopPolling();
    const affectedChats = this.backgroundJobs
      ? (await this.backgroundJobs.shutdownAll()).affectedChats
      : undefined;
    await Promise.allSettled([...this.chatProcessors.values()]);
    if (!affectedChats || affectedChats.size === 0) return;
    await Promise.all(
      [...affectedChats.entries()].map(([chatId, jobs]) =>
        this.sendMessage(chatId, formatCancelledNotice(jobs.length, true)),
      ),
    );
  }

  private chunkText(text: string, maxLen = 4000): string[] {
    if (text.length <= maxLen) return [text];
    const chunks: string[] = [];
    let remaining = text;
    while (remaining.length > 0) {
      if (remaining.length <= maxLen) { chunks.push(remaining); break; }
      // Prefer splitting at newline nearest to maxLen
      let cut = remaining.lastIndexOf("\n", maxLen);
      if (cut < maxLen * 0.5) cut = maxLen; // no good newline — hard cut
      chunks.push(remaining.slice(0, cut));
      remaining = remaining.slice(cut).trimStart();
    }
    return chunks;
  }

  private async sendRaw(
    chatId: string,
    text: string,
    opts?: { replyTo?: number; inlineKeyboard?: InlineKeyboard },
  ): Promise<{ messageId?: number }> {
    const body: Record<string, unknown> = { chat_id: chatId, text, parse_mode: "MarkdownV2" };
    if (opts?.replyTo) body.reply_to_message_id = opts.replyTo;
    if (opts?.inlineKeyboard) body.reply_markup = { inline_keyboard: opts.inlineKeyboard };

    const resp = await fetch(`${TELEGRAM_API}/bot${this.botToken}/sendMessage`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const data = await resp.json() as TelegramApiResponse;
    if (!data.ok) {
      // Retry without MarkdownV2
      body.parse_mode = undefined;
      const retry = await fetch(`${TELEGRAM_API}/bot${this.botToken}/sendMessage`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const retryData = await retry.json() as TelegramApiResponse;
      if (!retryData.ok) {
        this.log("error", "telegram sendMessage failed", { type: "telegram_send_error", chatId, error: JSON.stringify(retryData) });
      }
      return { messageId: retryData.ok ? retryData.result?.message_id : undefined };
    }
    return { messageId: data.result?.message_id };
  }

  /** Send a text message to a Telegram chat. Automatically chunks messages > 4000 chars. */
  async sendMessage(
    chatId: string,
    text: string,
    opts?: { replyTo?: number; inlineKeyboard?: InlineKeyboard },
  ): Promise<{ messageId?: number }> {
    try {
      const chunks = this.chunkText(text);
      let lastMessageId: number | undefined;
      for (let i = 0; i < chunks.length; i++) {
        // Only attach inlineKeyboard to the last chunk
        const chunkOpts = i === chunks.length - 1 ? opts : { replyTo: opts?.replyTo };
        const result = await this.sendRaw(chatId, chunks[i], i === 0 ? chunkOpts : { replyTo: undefined });
        lastMessageId = result.messageId ?? lastMessageId;
      }
      return { messageId: lastMessageId };
    } catch (err) {
      this.log("error", "telegram sendMessage network error", {
        type: "telegram_send_network_error",
        chatId,
        error: String(err),
      });
      return {};
    }
  }

  /** Answer a callback query to stop the loading indicator. */
  async answerCallbackQuery(callbackId: string, text?: string): Promise<void> {
    try {
      await fetch(`${TELEGRAM_API}/bot${this.botToken}/answerCallbackQuery`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ callback_query_id: callbackId, text }),
      });
    } catch {
      // best-effort
    }
  }

  /**
   * A callback query is the presser's own action: its sender is `cq.from`, never the
   * message the keyboard sits on. A forwarded message underneath does not make the press
   * forwarded, and only an allowlisted presser may act while trust mode is on. The trust
   * decision travels back to the caller so a performed press can be receipted against the
   * presser and the message the keyboard sits on.
   */
  private callbackGate(cq: NonNullable<TelegramUpdate["callback_query"]>): {
    refusal?: string;
    decision?: IngressTrustDecision;
    senderId: string;
    messageId: string;
    callbackId: string;
    /** The message id a receipt may name: absent when the press carries no message. */
    receiptMessageId?: string;
  } {
    const senderId = String(cq.from?.id ?? "");
    const messageId = cq.message?.message_id === undefined ? "(none)" : String(cq.message.message_id);
    const receiptMessageId = cq.message?.message_id === undefined ? undefined : messageId;
    const callbackId = cq.id;
    const ownerSenderIds = this.sessionOptions.ownerSenderIds ?? [];
    if (ownerSenderIds.length === 0) return { senderId, messageId, callbackId, receiptMessageId };
    const decision = classifyIngress({
      channel: "telegram",
      senderId,
      ownerSenderIds,
      addressedTo: true,
    });
    if (decision.trust === "owner") return { decision, senderId, messageId, callbackId, receiptMessageId };
    this.log("info", "channel callback refused for untrusted sender", {
      type: "channel_callback_refused",
      channel: "telegram",
      chatId: String(cq.message?.chat.id ?? ""),
      messageId,
      senderId: senderId || "(none)",
      reason: decision.reason,
    });
    return {
      decision,
      senderId,
      messageId,
      callbackId,
      receiptMessageId,
      refusal: "This sender is not on the owner allowlist, so channel buttons are not available.",
    };
  }

  /**
   * Receipt of a performed callback action: which message, from which authenticated sender,
   * authorized it. Written only after the action ran and only for an owner decision with a
   * message id, so the receipt never vouches for an action nothing can be pointed at.
   */
  private logActionReceipt(
    action: string,
    gate: { decision?: IngressTrustDecision; receiptMessageId?: string; callbackId?: string },
    chatId: string,
  ): void {
    const receipt = channelActionReceipt("telegram", action, {
      decision: gate.decision,
      messageId: gate.receiptMessageId,
      callbackId: gate.callbackId,
    });
    if (receipt === undefined) return;
    this.log("info", "channel action receipt", { ...receipt, chatId });
  }

  /** Handle an incoming callback_query (inline keyboard button press). */
  private async handleCallbackQuery(cq: NonNullable<TelegramUpdate["callback_query"]>): Promise<void> {
    const chatId = String(cq.message?.chat.id ?? "");
    const messageId = cq.message?.message_id ?? 0;
    const data = cq.data;
    if (!chatId || !data) {
      await this.answerCallbackQuery(cq.id);
      return;
    }

    const gate = this.callbackGate(cq);
    if (gate.refusal !== undefined) {
      await this.answerCallbackQuery(cq.id, gate.refusal);
      return;
    }

    if (this.onOwnerActivity && gate.decision?.trust === "owner") {
      this.reportOwnerActivity({ chatId, senderId: gate.decision.senderId, kind: "callback" });
    }

    try {
      const result = await this.sessionStore.handleCallback(chatId, data, messageId, cq.id);
      if (!result) {
        await this.answerCallbackQuery(cq.id);
        return;
      }
      // Only a press that performed an action writes a receipt: paging a keyboard changes
      // nothing, and refused presses and trust mode off never reach here.
      if (result.action !== undefined) {
        this.logActionReceipt(result.action, gate, chatId);
      }
      await this.answerCallbackQuery(cq.id, result.answerText);
      if (result.editKeyboard !== undefined && messageId) {
        await this.editMessageReplyMarkup(chatId, messageId, result.editKeyboard);
      }
      if (result.text) {
        await this.sendMessage(chatId, result.text);
      }
    } catch (err) {
      this.log("error", "telegram callback error", { type: "telegram_callback_error", chatId, error: String(err) });
      await this.answerCallbackQuery(cq.id);
    }
  }

  /** Edit an inline keyboard on an existing message. */
  async editMessageReplyMarkup(chatId: string, messageId: number, inlineKeyboard: InlineKeyboard | null): Promise<void> {
    try {
      await fetch(`${TELEGRAM_API}/bot${this.botToken}/editMessageReplyMarkup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          message_id: messageId,
          reply_markup: inlineKeyboard ? { inline_keyboard: inlineKeyboard } : undefined,
        }),
      });
    } catch {
      // best-effort
    }
  }
}

/** Parse opt-in background command config from env vars. Off unless ANIMA_TELEGRAM_BACKGROUND_COMMANDS is truthy. */
export function parseBackgroundCommandsFromEnv(
  env: Record<string, string | undefined> = Bun.env,
): TelegramBackgroundCommandsConfig | undefined {
  const raw = env.ANIMA_TELEGRAM_BACKGROUND_COMMANDS?.trim().toLowerCase();
  if (raw !== "true" && raw !== "1" && raw !== "on") return undefined;
  const thresholdRaw = Number(env.ANIMA_TELEGRAM_BACKGROUND_THRESHOLD_MS);
  const maxJobsRaw = Number(env.ANIMA_TELEGRAM_BACKGROUND_MAX_JOBS);
  return {
    enabled: true,
    ...(Number.isFinite(thresholdRaw) && thresholdRaw > 0 ? { thresholdMs: Math.floor(thresholdRaw) } : {}),
    ...(Number.isFinite(maxJobsRaw) && maxJobsRaw > 0 ? { maxJobsPerChat: Math.floor(maxJobsRaw) } : {}),
  };
}

/** Create a TelegramGateway from env vars. Returns null if not configured. */
export function createGatewayFromEnv(opts: {
  roomsDir?: string;
  memoryAdapter?: MemoryAdapter;
  sessionStore?: SessionStore;
  threadStore?: ThreadStore;
  log?: LogFn;
  onEnd?: (sessionId: string, agent: string) => Promise<void>;
}): TelegramGateway | null {
  const botToken = Bun.env.ANIMA_TELEGRAM_BOT_TOKEN;
  const webhookSecret = Bun.env.ANIMA_TELEGRAM_WEBHOOK_SECRET;
  const webhookUrl = Bun.env.ANIMA_TELEGRAM_WEBHOOK_URL;

  if (!botToken || !webhookSecret) {
    return null;
  }

  const polling = Bun.env.ANIMA_TELEGRAM_POLLING === "true" || Bun.env.ANIMA_TELEGRAM_POLLING === "1";
  const allowedChatIds = Bun.env.ANIMA_TELEGRAM_ALLOWED_CHAT_IDS?.split(",").map(s => s.trim()).filter(Boolean);
  const backgroundCommands = parseBackgroundCommandsFromEnv();

  return new TelegramGateway({
    botToken,
    webhookSecret,
    webhookUrl,
    polling,
    allowedChatIds,
    ownerSenderIds: parseOwnerSenderIds(Bun.env.ANIMA_TELEGRAM_OWNER_SENDER_IDS),
    ...(backgroundCommands ? { backgroundCommands } : {}),
    ...opts,
  });
}

/** Create one TelegramGateway per agent from ANIMA_TELEGRAM_BOT_TOKEN_<AGENT> env vars.
 *  Skips any agent whose token matches ANIMA_TELEGRAM_BOT_TOKEN (handled by main gateway). */
export function createMultiAgentGatewaysFromEnv(opts: {
  roomsDir?: string;
  memoryAdapter?: MemoryAdapter;
  sessionStore?: SessionStore;
  threadStore?: ThreadStore;
  log?: LogFn;
  onEnd?: (sessionId: string, agent: string) => Promise<void>;
}): TelegramGateway[] {
  const polling = Bun.env.ANIMA_TELEGRAM_POLLING === "true" || Bun.env.ANIMA_TELEGRAM_POLLING === "1";
  const webhookSecret = Bun.env.ANIMA_TELEGRAM_WEBHOOK_SECRET ?? "";
  const webhookUrl = Bun.env.ANIMA_TELEGRAM_WEBHOOK_URL;
  const mainToken = Bun.env.ANIMA_TELEGRAM_BOT_TOKEN;
  const allowedChatIds = Bun.env.ANIMA_TELEGRAM_ALLOWED_CHAT_IDS?.split(",").map(s => s.trim()).filter(Boolean);
  const backgroundCommands = parseBackgroundCommandsFromEnv();

  const gateways: TelegramGateway[] = [];
  const seenTokens = new Set<string>(mainToken ? [mainToken] : []);

  for (const [key, value] of Object.entries(Bun.env)) {
    const match = key.match(/^ANIMA_TELEGRAM_BOT_TOKEN_([A-Z0-9_]+)$/);
    if (!match || !value) continue;
    if (seenTokens.has(value)) continue; // skip duplicates / main bot reuse
    seenTokens.add(value);
    const agentName = match[1].toLowerCase();

    gateways.push(
      new TelegramGateway({
        botToken: value,
        webhookSecret,
        webhookUrl,
        polling,
        defaultAgent: agentName,
        allowedChatIds,
        ownerSenderIds: parseOwnerSenderIds(Bun.env.ANIMA_TELEGRAM_OWNER_SENDER_IDS),
        ...(backgroundCommands ? { backgroundCommands } : {}),
        ...opts,
      }),
    );
  }

  return gateways;
}

/**
 * Structured provenance from Telegram's own metadata: forwarded content and quoted
 * reply text. Both are authored elsewhere, so they are never treated as the sender's
 * own instruction. Nothing here is parsed out of the message body.
 */
export function telegramContentOrigin(msg: TelegramMessage): IngressContentOrigin | undefined {
  const origin: IngressContentOrigin = {};
  const forwarded = msg.forward_origin;
  if (forwarded) {
    const from = forwarded.type === "user" && forwarded.sender_user
      ? `user ${forwarded.sender_user.id}`
      : forwarded.type === "hidden_user"
        ? `hidden user ${singleLineLabel(forwarded.sender_user_name ?? "unknown")}`
        : forwarded.type === "chat" && forwarded.sender_chat
          ? `chat ${forwarded.sender_chat.id}`
          : forwarded.type === "channel" && forwarded.chat
            ? `channel ${forwarded.chat.id}`
            : "unknown";
    origin.forwardedFrom = from;
  } else if (msg.forward_from) {
    origin.forwardedFrom = `user ${msg.forward_from.id}`;
  } else if (msg.forward_from_chat) {
    origin.forwardedFrom = `chat ${msg.forward_from_chat.id}`;
  } else if (msg.forward_sender_name) {
    // The legacy hidden-forward name is authored by the forwarder too, so it is
    // flattened where it is built: the frame flattens again, but nothing that reaches
    // it should already carry a line break.
    origin.forwardedFrom = `hidden user ${singleLineLabel(msg.forward_sender_name)}`;
  }
  const quote = msg.quote?.text;
  if (typeof quote === "string" && quote.trim().length > 0) origin.quote = quote;
  return origin.forwardedFrom === undefined && origin.quote === undefined ? undefined : origin;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
