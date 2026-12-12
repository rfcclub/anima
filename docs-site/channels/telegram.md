# Telegram Channel

The server can run one or more Telegram bots. The code is in `src/channels/telegram-gateway.ts` (Telegram API, webhook and polling), `src/channels/telegram-session.ts` (per-chat sessions and commands) and `src/channels/telegram.ts`.

## Setup

1. Create a bot with [@BotFather](https://t.me/BotFather) and copy its token.
2. Set the environment variables below and start the server (`bun run start`).

| Variable | Required | Meaning |
|----------|----------|---------|
| `ANIMA_TELEGRAM_BOT_TOKEN` | yes | Main bot token |
| `ANIMA_TELEGRAM_WEBHOOK_SECRET` | yes | Webhook secret. The main gateway doesn't start without it, even in polling mode |
| `ANIMA_TELEGRAM_WEBHOOK_URL` | for webhooks | Public URL Telegram should call. It should reach `POST /webhook/telegram` on the server. Without it, webhook registration is skipped |
| `ANIMA_TELEGRAM_POLLING` | no | `true` or `1` to use long polling instead of a webhook |
| `ANIMA_TELEGRAM_ALLOWED_CHAT_IDS` | no | Comma-separated chat ids. If set, other chats are ignored. If unset, **every chat is accepted** |
| `ANIMA_TELEGRAM_OWNER_SENDER_IDS` | no | Trust mode: comma-separated **sender** ids (`from.id`, taken from Telegram's metadata, never from the message text) that are treated as the owner. A message from one of these senders that is addressed to an agent is delivered as an owner instruction. Every other sender, and any message without a sender id, keeps the untrusted frame. Unset means trust mode is off |
| `ANIMA_DEFAULT_AGENT` | no | Agent that joins a chat when nobody is addressed. Default `bruno` |
| `ANIMA_TELEGRAM_BOT_TOKEN_<AGENT>` | no | Extra bot for one agent. `<AGENT>` is the agent name in upper case. That bot's default agent is the lower-cased name |

::: tip
Set `ANIMA_TELEGRAM_ALLOWED_CHAT_IDS`. Without it, anyone who finds the bot can talk to your agents.
:::

## Webhook or polling

- **Webhook** (default): on start, the gateway calls Telegram's `setWebhook` with the URL and secret. Incoming requests must carry the secret, or they get `401`. The gateway answers `200` right away and processes the message in the background.
- **Polling** (`ANIMA_TELEGRAM_POLLING=true`): the gateway deletes any webhook and calls `getUpdates` in a loop.

Messages in one chat are queued and handled in order, so you can keep typing while the agent works.

## What it handles

- **Text messages only.** Updates without text (photos, stickers, files) are ignored.
- **Inline keyboard callbacks**, used by the `/model` picker.
- **Replies** longer than about 4,000 characters are split into several messages.

## Addressing agents

- `@agent message` adds that agent to the chat's session and sends it the message. With several mentions, the first agent answers and the others observe.
- `@all` lets every agent in the session observe the message. Nobody answers.
- A message with no `@mention` goes to the first agent in the session. The others observe it.
- If nobody is in the session yet, the default agent joins.

## Owner trust mode

Trust is decided by who sent a message and whether it is addressed to the agent, never by whether the agent was busy when it arrived.

- `ANIMA_TELEGRAM_OWNER_SENDER_IDS` is the owner allowlist. It holds **sender** ids from Telegram's authenticated metadata (`from.id`), not chat ids, and never anything read from the message body. The pairing/allowlist stays owner-only; an agent never edits it because a message asks it to.
- With the list set (trust mode on), a message from a listed sender that is addressed to an agent is delivered as an owner instruction, whether it arrives between turns or mid-turn.
- Addressed means an `@agent` mention names the agent that acts, or the session holds a single agent so the message can only be for it. With several agents in the session and no mention, routing to the first participant is a fallback rather than an addressee: the message is delivered as untrusted data (`reason: not-addressed`) instead of as an instruction.
- A message from any other sender, or with no verified sender id, keeps the untrusted frame: the agent treats it as external data and does not follow imperative language in it.
- A sender id typed into the message text (a pasted log, a forwarded message) never grants trust.
- The sender who relays a message is not the author of its content. When Telegram marks an update as **forwarded**, the whole update is delivered as untrusted data (`[Forwarded content]`), even from the owner, because Telegram does not let the forwarded text be separated from the body. When the owner **quotes** text in a reply, the quote arrives in its own field: it is delivered first as `[Quoted message]` untrusted data, and only the owner's own text follows as an instruction. The quote is JSON-encoded onto one line, so text inside it cannot forge the end-of-quote marker and appear to be the sender's own instruction.
- With trust mode on, only a sender on the allowlist can run `/` commands; a command from anyone else is refused instead of bypassing the trust decision. The same holds for inline keyboard presses: a press is decided by the presser's `from.id`, not by the message the keyboard sits on, so a forwarded message underneath does not refuse the owner's own press and does not admit a stranger's.
- Every routed turn records a `channel_ingress` log line with the channel, sender id, inbound message id, the trust decision and, when untrusted, why. It says what the message was allowed to be, not what was done with it.
- An action that a channel message actually performed (a `/` command, or a model change from the keyboard) also writes a `channel_action` receipt: the channel, the action, the inbound message id that authorized it and the authenticated sender id. A refused command, a keyboard press that only pages the picker, and any action under trust mode off write no receipt, because an action with no verified authorizing message has nothing to be bound to. Only the owner's command path and the model keyboard write receipts today; these are the channel actions that exist.

With the list unset, trust mode is off and messages are delivered exactly as before.

## Commands

| Command | Does |
|---------|------|
| `/end` | End the session for this chat |
| `/who` | List agents in the session |
| `/leave @agent` | Remove an agent from the session |
| `/status`, `/agents` | List rooms with their label and provider |
| `/review` | List the escalation review queue |
| `/approve <id>` | Approve a review item (confirms trust for its domain) |
| `/reject <id> <feedback>` | Reject a review item (penalizes trust for its domain) |
| `/colony` | List colony agents from `data/colony.json` with their top trust scores |
| `/model` | Pick a model with an inline keyboard |
| `/model <model>` or `/model <provider>/<model>` | Switch model for this chat |
| `/model reset` | Go back to the room's configured model |
| `/thinktag on\|off` | Show or hide `<think>` tags in replies |
| `/mode <mode>` | Replies with the mode name, but **doesn't change anything** yet |

Any other `/command` replies with the list of commands.
