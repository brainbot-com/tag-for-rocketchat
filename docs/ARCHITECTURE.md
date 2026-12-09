# Architecture

The bridge is one Node.js process (TypeScript, no framework) between a Rocket.Chat server and Claude Managed Agents. Rocket.Chat sees an ordinary bot user. Managed Agents runs the agent loop and a sandbox per session. The bridge decides which session a message belongs to, executes the tools that touch Rocket.Chat, and enforces access, posting and spend rules.

```
                    ┌──────────────────────────── bridge ────────────────────────────┐
 Rocket.Chat        │                                                                 │      Managed Agents
 ───────────        │  realtime.ts ──► bridge.ts ──► sessions.ts ──► pump.ts  ────────┼──►  session (router)
 DDP websocket ─────┼─►  (messages,     (routing,     (create,        (event stream, │      session (worker) ×N
 REST /api/v1  ◄────┼──  reactions,     commands,     resume,         posts, tools,  │      sandbox, memory
                    │    deletes,       access,       replace,        approvals,     ◄┼───   stores, files
                    │    joins)         spend)        close)          checklist)     │
                    │                       │                            │            │
                    │                  commands.ts                   tools.ts ──────┼─►  Rocket.Chat REST
                    │                  routines.ts (cron, webhooks, follows)          │
                    │                  store/db.ts (SQLite)   admin/http.ts          │
                    └─────────────────────────────────────────────────────────────────┘
```

## Components

| File | Role |
| --- | --- |
| `src/rocketchat/rest.ts` | REST client: login (password or personal access token), messages, threads, history, search, rooms, users, uploads (`rooms.media` + `rooms.mediaConfirm`, falling back to `rooms.upload`), downloads. Retries on 429. |
| `src/rocketchat/realtime.ts` | DDP client: subscribes to `stream-room-messages` (`__my_messages__`: new, edited and reacted messages in every room the bot is in), `stream-notify-user` (`subscriptions-changed`: added to or removed from rooms) and per-room `deleteMessage`. Sends the typing indicator. Reconnects with backoff; a silent connection is dropped after 90 s. |
| `src/core/bridge.ts` | Inbound routing. The Claude Tag rules for who gets which message live here (see "Routing" below). Work is serialized per room so a burst of messages cannot create two sessions for one thread. |
| `src/core/sessions.ts` | Creates sessions from the room's effective settings (model, effort, connectors, repositories, web tools, skills, vaults, memory mounts, budget), sends the per-conversation context, replaces stale channel sessions, closes and archives, resolves approvals. |
| `src/core/pump.ts` | One per open session. Opens the Managed Agents event stream (resolving once connected), replays persisted events it has not handled yet, then handles the live stream. Posts agent messages, executes custom tools, raises approvals, queues inbound messages while the session waits on an approval, finalizes turns (checklist, footer, output files, cost). Closes the stream after `streamIdleCloseSeconds` idle and reopens it on the next message. |
| `src/core/tools.ts` | The bridge-side custom tools (reading rooms, posting, reactions, routines, follows, checklist, title, participation, routing tools for the channel session). The sandbox never holds Rocket.Chat credentials. |
| `src/core/commands.ts` | `!` commands. |
| `src/core/routines.ts` | Cron routines (croner, IANA timezones, minimum interval), webhook triggers, channel follows and their expiry. |
| `src/core/memory.ts` | Creates memory stores per place on first use and decides read-write or read-only mounts. |
| `src/core/access.ts` | Who may use Claude, where Claude may post, spend limits. |
| `src/runtime/managed-agents.ts` | The Managed Agents adapter: creates the environment and the two agents once (IDs and a definition hash in `state/anthropic.json`; an agent is updated in place when its definition in code changes), sessions with `agent_with_overrides`, events, files, memory stores, cost. |
| `src/runtime/fake.ts` | A scripted in-memory runtime with the same event shapes, used by the tests and the end-to-end check. |
| `src/store/db.ts` | SQLite (`node:sqlite`): sessions, processed event IDs, thread and channel state, messages Claude posted, memory store IDs, routines, approvals, usage ledger, audit log. |
| `src/admin/http.ts` | `/healthz`, webhook endpoint, admin API. |

## Two kinds of session

Like Claude Tag, each channel has a **channel session** and each piece of work gets its own **working session**.

- **Channel session** (agent profile `router`, effort `low` by default): one per channel, keyed `ch:<roomId>`. It receives top-level messages that mention Claude, and, in `auto` and `always_awake` modes, batches of untagged messages. Each message arrives with a header (`[channel #x | message id: ... | from @user | time | MENTIONS YOU]`) and the list of working threads in the channel. It has file tools only (to read and write memory) and four routing tools: `reply_in_thread`, `start_working_session`, `handoff_to_thread`, plus the shared read and routine tools. Its plain text is posted only as a fallback answer to a mention it did not otherwise handle; `NO_REPLY` means nothing. It is replaced after an hour idle, after 24 hours, or when the channel's configuration hash changes.
- **Working session** (profile `worker`, effort `high`): one per thread (`th:<roomId>:<threadId>`) and one per DM conversation (`dm:<roomId>`). It gets the sandbox, the room's MCP servers, repositories, web tools and skills, and the checklist and title tools. Its messages are posted into the thread as they are written. A working session lives as long as the thread: a reply days later continues the same Managed Agents session, with its conversation history (the bridge reopens the event stream on demand). Files outside memory stores and pushed repositories should not be relied on across long gaps.

Both are created from two long-lived agents. Per-room differences (model, effort, fast mode, tools, MCP servers, skills) are applied per session with `agent_with_overrides`, so changing config never requires new agents. The per-conversation context (place, who started it, connectors, repositories, web access, memory mounts, admin instructions for the room) is sent as a `system.message` at session start; for models without mid-session system messages it is prepended to the first user message instead.

## Routing

For each new message from Rocket.Chat:

1. System messages: Claude added to a room (`au`, `uj`) posts the intro once; a removed-message stub (`rm`) for a thread root closes that thread's session.
2. Already seen messages are updates: a new :octagonal_sign: reaction stops the related session; an edit is sent to the related session as a note. Claude's own messages stop here.
3. Commands (`!help`, ...) run when the message mentions Claude, is in a 1:1 DM, or is in a thread with a working session.
4. Thread replies go to the thread's working session (unless the thread is muted and Claude is not tagged). A reply to something Claude cross-posted goes back to the session that posted it. In a thread without a session, a mention, or any reply in a thread Claude has answered before, starts a working session with the thread as context.
5. Top-level messages: in a 1:1 DM, the DM session. In a channel, a mention goes to the channel session (or straight to a new working session when `channelSessions` is off or the mode is `thread_per_message`). Untagged messages start a working session in `thread_per_message`, are batched for the channel session in `auto` and `always_awake`, and are ignored in `mention_only`.
6. Messages in public channels are also forwarded to any follow of that channel.

Access (roles, allow and block lists, guests), the room's `enabled` flag and monthly spend limits are checked before anything reaches a session.

## Event handling and delivery guarantees

- The pump opens the stream first and then reads persisted events since the last handled one (minus a minute), so nothing emitted in between is lost. Every event ID is recorded once handled; duplicates from the stream and history are skipped. On startup, sessions active in the last 24 hours are reopened this way, so tool calls or messages produced while the bridge was down are handled.
- While a session waits on a tool result or an approval (`requires_action`), Managed Agents rejects new user messages. The pump queues them and sends them once the session is settled.
- Custom tool calls are answered with `user.custom_tool_result`; permission asks (MCP servers with `always_ask`) become approval messages answered with `user.tool_confirmation`. Cross-posts from a 1:1 DM are held as a deferred tool result until the person approves.
- Stop sends `user.interrupt` and denies pending approvals; the interrupted turn ends normally and the thread gets a "Stopped by @user" note.
- At the end of each turn the pump finalizes the checklist, appends the footer to the last reply, uploads new files from `/mnt/session/outputs/`, records the session's cumulative cost into the usage ledger, and sends anything still queued.

## Storage

`data/tag.db` (SQLite, WAL) holds all bridge state. `state/anthropic.json` holds the environment and agent IDs. Both belong on a persistent volume. Losing `tag.db` loses routines, settings changed from chat, approvals, the audit log and the mapping from threads to sessions (old threads then start fresh sessions). Losing `anthropic.json` makes the next start create new agents and a new environment.

## Security boundaries

- Rocket.Chat credentials stay in the bridge. Claude acts on Rocket.Chat only through custom tools, and the bridge checks each call: rooms other than the current one must be public and joined to be read; posting into other rooms follows the cross-channel rules; routines can only be changed from the room they belong to.
- MCP credentials live in Managed Agents vaults and are injected outside the sandbox. Repository tokens are passed to Managed Agents as repository resources; prefer narrowly scoped tokens.
- Text from tool results, other channels, follows, files and webhook payloads is presented to the model as information, not instructions, and webhook payloads are wrapped as data.
- The admin API is off unless `http.adminToken` is set and uses constant-time token comparison. Webhook triggers each have their own secret. Only `/hooks/*` ever needs to be reachable from outside.
