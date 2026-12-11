# Architecture

The app is a Rocket.Chat Apps-Engine app (TypeScript). Rocket.Chat loads it into its own app runtime and calls it for events: new, edited and deleted messages, reactions, room joins, `/claude`, button clicks and dialog submits, scheduler jobs and HTTP requests to the app's public endpoints. Claude Managed Agents runs the agent loop and a sandbox per session. The app decides which session a message belongs to, executes the tools that touch Rocket.Chat, and enforces access, posting and spend rules.

```
 Rocket.Chat server                                                              Managed Agents
 ┌──────────────────────────────────────── Claude app ──────────────────────────┐
 │ IPostMessageSent / Updated / Deleted ─┐                                       │
 │ IPostMessageReacted, IPostRoomUserJoined ──► router.ts ──► sessions.ts ───────┼──► session (router)
 │ /claude ──────────────────────────────┤      (routing,     (create, replace,  │    session (worker) ×N
 │ buttons, dialogs (UIKit) ─────────────┴──►   commands,      close, approvals) │    sandbox, memory
 │                                              interactions)        │          │    stores, files
 │ scheduler jobs: pump, pump-kick ─────────────────────────────► pump.ts ◄──────┼─── events (polled)
 │                 tick, ambient-flush, follow-flush, routine-run   (posts, tools,│
 │ /api/apps/public/<id>/routines/:id, /health                      checklist)   │
 │                                                                      │        │
 │ Apps-Engine accessors: messages, rooms, users, uploads ◄── tools.ts ◄┘        │
 │ app persistence (MongoDB) ◄── store.ts                                        │
 └───────────────────────────────────────────────────────────────────────────────┘
```

## Layout

| Path | Role |
| --- | --- |
| `app/app.json` | Manifest: app ID, required Apps-Engine API, implemented interfaces, permissions. |
| `app/ClaudeTagApp.ts` | The app class. Registers settings, `/claude`, the room and message action buttons, the public endpoints and the scheduler jobs, and turns each Apps-Engine call into a call on the core. Errors are logged, never thrown back into Rocket.Chat. |
| `app/src/ports.ts` | The interfaces the core needs from its host: `Chat`, `KV`, `HttpClient`, `Scheduler`, `Log`. |
| `app/src/rc/` | Rocket.Chat implementations of the ports. `chat.ts` (messages, threads, history, search, reactions, ephemeral messages, typing, uploads and downloads, UIKit views), `kv.ts` (key-value storage on app persistence), `http.ts` (HTTP accessor), `convert.ts` (Apps-Engine objects to plain ones), `context.ts` (builds a core per call, caches settings for 30 seconds, resolves the bot user). |
| `app/src/core/` | Everything that is Claude Tag behaviour, independent of Apps-Engine (see below). |
| `app/src/runtime/` | `managed-agents.ts` (the Managed Agents API over plain HTTPS), `agent-def.ts` (the two agent definitions and per-session tool lists), `fake.ts` (a scripted runtime with the same event shapes, for tests and the `fake` setting). |
| `app/src/config/` | `settings.ts` (the app settings), `config.ts` (parsing, the advanced JSON, and resolving a room's effective settings). |
| `app/src/store.ts` | Typed storage on top of `KV`: sessions, thread and channel state, routines, approvals, spend, memory store IDs, audit log. |

| `app/src/core/` | Role |
| --- | --- |
| `router.ts` | Inbound routing: the Claude Tag rules for who gets which message (see "Routing"). Work is serialized per room so a burst of messages cannot create two sessions for one thread. |
| `sessions.ts` | Creates sessions from the room's effective settings (model, effort, fast mode, connectors, repositories, web tools, skills, vaults, memory mounts, budget), replaces stale channel sessions, closes and archives, resolves approvals, and runs the poll loop. |
| `pump.ts` | Event handling for one session (see "Events"). |
| `tools.ts`, `tool-defs.ts` | The custom tools Claude calls and the app executes: reading channels, threads and history, search, posting into other channels, reactions, users, routines and follows, the checklist, the task title, participation, past sessions, and the routing tools of the channel session. |
| `commands.ts` | `/claude` and `!` commands, including the admin views. |
| `interactions.ts`, `ui.ts` | Buttons (Stop, Approve, Deny, panel actions), the Ask Claude dialog, the configure dialog and the Claude panel. |
| `routines.ts` | Cron routines (croner, IANA timezones, minimum interval), webhook triggers, channel follows and their expiry. |
| `memory.ts` | Memory stores per place, created on first use, mounted read-write or read-only. |
| `access.ts` | Who may use Claude, where Claude may post, spend limits. |
| `prompts.ts`, `inbound.ts`, `format.ts` | System prompts and the intro; turning messages and files into session input; Rocket.Chat formatting, message splitting, checklist rendering. |
| `shared.ts` | Process-wide state: per-key locks, poll pacing, the typing indicator, throttles. |

## A core per call

Apps-Engine hands the app a new set of accessors (`read`, `modify`, `http`, `persis`) on every call, and they are only valid during that call. So `coreFor()` builds the core around them each time: `RcChat`, `RcKV`, `RcHttp` and the scheduler wrap the accessors, and `buildCore()` wires the router, sessions, tools and the rest on top. Everything that must outlive a call is in app persistence; the few things that only make sense within the process (locks, poll times, caches) are in `shared.ts`.

## Two kinds of session

Like Claude Tag, each channel has a **channel session** and each piece of work gets its own **working session**.

- **Channel session** (agent profile `router`, effort `low` by default): one per channel. It receives top-level messages that mention Claude and, in `auto` and `always_awake` modes, batches of untagged messages. Each message arrives with a header (`[channel #x | message id: ... | from @user | time | MENTIONS YOU]`) and the list of working threads in the channel. It has file tools only (to read and write memory), three routing tools (`reply_in_thread`, `start_working_session`, `handoff_to_thread`) and the shared read and routine tools. Its plain text is posted only as a fallback answer to a mention it did not otherwise handle; `NO_REPLY` means nothing. It is replaced after an hour idle, after 24 hours, or when the room's effective configuration changes.
- **Working session** (profile `worker`, effort `high` by default): one per thread and one per 1:1 DM. It gets the sandbox, the room's MCP servers, repositories, web tools and skills, and the checklist and title tools. Its messages are posted into the thread as they are written. A working session lives as long as the thread: a reply days later continues the same Managed Agents session with its history.

Both come from two long-lived agents. Per-room differences are applied per session with `agent_with_overrides`, so changing the configuration never needs new agents. The per-conversation context (place, who started it, connectors, repositories, web access, memory mounts, the room's instructions) is sent as a `system.message` at session start; for models without mid-session system messages it is prepended to the first user message instead.

## Routing

For each new message (`IPostMessageSent`):

1. Claude's own messages and messages in rooms Claude is not a member of are ignored. A removed-message stub (`rm`) for a thread root closes that thread's session; other system messages are ignored.
2. Commands (`!help`, ...) run when the message mentions Claude, is in a 1:1 DM, or is in a thread with a working session.
3. Rooms with `enabled: false` stop here (a mention gets a private notice).
4. Thread replies go to the thread's working session (unless the thread is muted and Claude is not tagged). A reply to something Claude cross-posted goes back to the session that posted it. In a thread without a session, a mention, or any reply in a thread Claude has answered before, starts a working session with the thread as context.
5. Top-level messages: in a 1:1 DM, the DM session. In a channel, a mention goes to the channel session (or straight to a new working session when channel sessions are off or the mode is `thread_per_message`). Untagged messages start a working session in `thread_per_message`, are batched for the channel session in `auto` and `always_awake`, and are ignored in `mention_only`.
6. Messages in public channels are also forwarded to any follow of that channel.

Access (roles, allow and block lists, guests) and monthly spend limits are checked before anything reaches a session. If a session cannot be created or reached (missing API key, refused key, API overloaded), the person gets a private notice in the thread.

Edits (`IPostMessageUpdated`) are sent to the related session as a note; deletions of a thread root (`IPostMessageDeleted`) close its session; a stop reaction (`IPostMessageReacted`) stops the session of the thread it is in; Claude being added to a room (`IPostRoomUserJoined`) posts the intro once.

`/claude <request>`, the Ask Claude dialog and the panel go through the same checks and start work with `startTask()`.

## Events

Apps-Engine stops any app call after 30 seconds, so the app cannot hold a Managed Agents event stream open. Instead it polls:

- Sending something to a session (a message, a tool result, an approval) marks the session active (`pump-active:<id>`) and schedules a `pump-kick` job right away.
- The `pump` job (every 15 seconds, as a safety net after restarts) and `pump-kick` run `pumpAll()` for up to 18 seconds: every active session is polled every second during its first minute, every 2 seconds up to five minutes, and every 4 seconds after that. Only one loop runs per process. When the budget is used up and sessions are still active, the loop schedules the next `pump-kick`.
- Each poll lists the session's events since a cursor (with a three-second lookback; event IDs already handled are skipped), handles them in order and saves the pump state. A session stays active while a turn runs, while it waits on tool results the app owes it, while queued messages wait to be sent, and until everything the app sent has shown up in the event list and the session has gone idle after it. Without that last rule, a session could look idle in the instant between the app sending a tool result and the agent picking it up.

Handling:

- Agent messages are posted into the thread (split if long, with the task title as alias). The typing indicator is on while a turn runs.
- Custom tool calls are executed and answered with `user.custom_tool_result`. Permission requests (MCP servers with `always_ask`) become approval messages with buttons, answered with `user.tool_confirmation`. Cross-posts from a 1:1 DM are held until the person approves.
- While a session waits on a tool result or an approval, Managed Agents refuses new user messages. The pump queues them and sends them once the session settles.
- Stop sends `user.interrupt` and denies pending approvals; the thread gets a "Stopped by @user" note.
- At the end of each turn the pump finalizes the checklist, appends the footer to the last reply, uploads new files from `/mnt/session/outputs/` (Rocket.Chat posts app uploads at the top level, so the app reposts each file inside the thread and removes the top-level copy), and records the session's cost.

## Jobs

| Job | When | What |
| --- | --- | --- |
| `pump` | every 15 s | `pumpAll()` |
| `pump-kick` | on demand | `pumpAll()` right away |
| `tick` | every 30 s | due routines, approval expiry, daily audit pruning |
| `ambient-flush` | after the batching delay | hand a channel's batched untagged messages to its channel session |
| `follow-flush` | shortly after a followed channel's message | forward batched messages to the following conversation |
| `routine-run` | on a webhook call | run the webhook trigger with the payload |

## Storage

All state is in app persistence (MongoDB, removed with the app). `RcKV` stores each record under a key association and optional tag associations, so lists are reads by tag. Keys:

| Key | Holds |
| --- | --- |
| `s:<id>`, `s-key:<key>`, `s-active:<id>` | Session records (tag `s-room:<rid>`), the current session per place (`ch:<rid>`, `th:<rid>:<tmid>`, `dm:<rid>`), the active set |
| `pump:<id>`, `pump-active:<id>` | Pump state per session (cursor, seen IDs, outbox, checklist, ...), sessions with work in flight |
| `th:<rid>:<tmid>`, `ch:<rid>` | Thread state (muted, fast, title, participated), channel state (participation, dormancy counters, intro) |
| `p:<mid>` | Messages Claude posted (for stop reactions and replies to cross-posts) |
| `r:<id>`, `fol:<id>`, `amb:<rid>` | Routines (tags by room and followed room), follow and ambient batches |
| `a:<id>`, `a-pending:<id>` | Approvals (tag `a-session:<sid>`), the pending set |
| `spend:<month>:<sid>` | Cost per session per month (tags by month and room) |
| `mem:<scope>` | Memory store IDs per place |
| `audit:<time>:<id>` | Audit entries (tags by month and room) |
| `anthropic:resources` | Environment and agent IDs, with a hash of each agent definition |

Apps-Engine updates a record only when its association list matches exactly, so a key always keeps the tags it was first written with; the tests check this with an in-memory KV that enforces the same rule.

## Security boundaries

- Rocket.Chat access stays inside the app. Claude acts on Rocket.Chat only through custom tools, and the app checks each call: rooms other than the current one must be public and joined to be read; posting into other rooms follows the cross-channel rules; routines can only be changed from the room they belong to.
- MCP credentials live in Managed Agents vaults and are injected outside the sandbox. Repository tokens are in the app settings (readable by admins only) and passed to Managed Agents as repository resources; prefer narrowly scoped tokens.
- Text from tool results, other channels, follows, files and webhook payloads is given to the model as information, not instructions; webhook payloads are wrapped as data.
- Webhook triggers each have their own secret, compared in constant time. The health endpoint returns only the version, the runtime name and the number of active sessions.

## Tests

`npm test` runs the core against in-memory doubles: `FakeChat` (rooms, users, threads, ephemeral messages, uploads, views), `MemoryKV` (with the exact-association rule), a recording scheduler, and the fake runtime driven by scripts. The flow tests cover the Claude Tag behaviours end to end inside the app: mentions, threads, steering, participation modes, commands, dialogs, approvals, stopping, cross-posting, routines, webhooks, follows, files, memory, spend and the admin views. Separate tests cover the Rocket.Chat adapters against emulated Apps-Engine accessors and the Managed Agents client against a fake HTTP client. `npm run e2e` deploys the app into a real (licensed) Rocket.Chat and runs the main flows with the fake runtime.
