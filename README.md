# tag-for-rocketchat

Claude Tag, for Rocket.Chat. Tag `@claude.bot` in a channel, a thread or a DM, or use `/claude`, and hand it work: questions about the channel's history, summaries, documents from long threads, data questions, code fixes, recurring jobs. Claude answers in a thread under your message, keeps a live checklist with a Stop button while it works, and anyone in the thread can reply to steer it.

This is a [Rocket.Chat App](https://developer.rocket.chat/docs/rocketchat-apps-engine) that runs inside your Rocket.Chat server and uses [Claude Managed Agents](https://platform.claude.com/docs/en/managed-agents/overview) for the agent loop and sandbox. It reproduces the behaviour of [Claude Tag](https://claude.com/docs/claude-tag/overview) (Claude in Slack): a channel session that triages and one working session per thread, memory per place, routines, follows, webhook triggers, cross-channel posting rules, approvals with buttons, spend limits and an audit log. It is tested against Rocket.Chat 8.9.0.

It is a community project, not an official Anthropic or Rocket.Chat product.

```
 Rocket.Chat 8.x server                                         Claude Managed Agents
 ┌──────────────────────────────────────────────────────┐
 │ messages, reactions, joins ──► Claude app            │  HTTPS   agent loop, sandbox per
 │ /claude, buttons, modals   ──► (Apps-Engine)  ───────┼────────► session, memory stores,
 │ ◄── replies, checklists, files, panel                │          files
 └──────────────────────────────────────────────────────┘
```

## What it does

| You do | Claude does |
| --- | --- |
| `@claude.bot what did we decide about the release?` in a channel | The channel session reads the channel and answers in a thread under your message. |
| `@claude.bot investigate why checkout got slow` | Starts a working session in the thread: keeps a checklist edited in place (with a Stop button), posts the result, attaches files it produced. |
| Reply in that thread (no tag needed) | Your reply steers the running work. Anyone in the thread can do this. |
| **Ask Claude** in a message's menu | A dialog asks what to do with that message; Claude works in its thread. |
| `/claude summarize this week` | Posts your request and works in the thread under it (in a DM, in the DM). |
| The **Claude** button in a room's header | Panel with what Claude can reach here, working threads, routines (pause, resume, delete), participation and spend. |
| Press Stop, react with :octagonal_sign:, or `/claude stop` | Stops the current work. |
| `@claude.bot every weekday at 9 summarize yesterday here` | Creates a routine (cron, at most hourly) that runs with this room's access. |
| `@claude.bot follow #incidents and tell me about outages` | Forwards new messages from that channel to this conversation. |
| `@claude.bot post the summary in #announcements` | Posts there with an attribution line, under Claude Tag's rules for which rooms may post where. |
| DM Claude | A private working session with its own memory. |

Full mapping to Claude Tag, including where Rocket.Chat needed a different design: [docs/FEATURES.md](docs/FEATURES.md).

## Commands

`/claude <command>`, answered so only you see it. In a message, `@claude.bot !<command>` works too (in DMs and in threads Claude works in, `!<command>` alone).

| Command | What it does |
| --- | --- |
| `help` | Usage and commands |
| `status` | What Claude is doing here and what it cost |
| `stop` | Stop the current work in this thread |
| `restart` | Start fresh; the next reply rereads the thread |
| `fast on\|off` | Faster output in this thread, at a higher price |
| `mute` / `unmute` | In a thread: only answer when tagged. In a channel: mention-only |
| `configure [participation <mode>]` | What Claude can reach here; opens a dialog to change participation |
| `panel` | Open the Claude panel for this room |
| `routines [#channel]` | List routines, webhook triggers and follows (`scheduled` works too) |
| `fork [#channel] <request>` | Start a new thread that carries this thread's context |
| `approve <id>` / `deny <id> [reason]` | Answer an approval request (the buttons do the same) |
| `feedback <text>` | Send feedback to the admins (audit log) |
| `admin usage\|audit\|sessions\|close\|memory` | For Rocket.Chat admins: server-wide spend, audit log, sessions and memory |

Anything else after `/claude` is a request. Participation modes per channel: `mention_only`, `auto` (Claude may answer untagged messages when clearly useful; stops reading after 100 messages or 10 days without involvement), `always_awake`, `thread_per_message` (every top-level message gets a working session).

## Install

Requirements: Rocket.Chat 7.0 or later (tested on 8.9.0) on a **Starter, Pro or Enterprise** plan. Since Rocket.Chat 7.0, Community workspaces cannot enable private apps; see [docs/ADMIN.md](docs/ADMIN.md#requirements). An Anthropic API key with access to Managed Agents.

1. Build the package: `npm ci && npm run package` writes `app/dist/claude_0.2.0.zip`.
2. Install it: **Administration > Apps > Private Apps > Upload private app**, accept the permissions. Or from a shell: `RC_URL=https://chat.example.com RC_USER_ID=... RC_TOKEN=... npm run deploy` (an admin's personal access token; the script grants the app's permissions, which a plain REST upload does not).
3. **Administration > Apps > Claude > Settings**: paste the Anthropic API key. Everything else has defaults.
4. Invite Claude: `/invite @claude.bot` in a channel. It introduces itself. People can DM it right away.

Details, settings, connectors and the per-channel JSON: [docs/ADMIN.md](docs/ADMIN.md).

## Costs and data

Managed Agents is a beta API. Each session is billed for tokens plus sandbox runtime, at list price, on the Anthropic account whose key you configure. Limits: a per-session budget (enforced by the platform), monthly limits per room and for the server (enforced by the app from the cost Managed Agents reports).

What leaves your server: the messages Claude is asked to handle, the thread or channel context it reads (only rooms it is a member of), files people attach for it, and tool results. Rocket.Chat credentials never leave the server: Claude reads and posts through tools the app executes inside Rocket.Chat. Session histories and memory stores live in your Anthropic workspace; the app archives sessions it replaces.

## Development

```bash
npm ci
npm test            # unit and flow tests: in-memory Rocket.Chat double, scripted fake agent runtime
npm run typecheck
npm run package
```

End-to-end on a real Rocket.Chat with the fake runtime (no model calls). The workspace must allow private apps, so use a licensed test workspace; the script installs the app, creates a test user and channel, and restores the app settings it changes:

```bash
RC_URL=https://test-chat.example.com RC_USER=admin RC_PASSWORD=... npm run e2e
```

`e2e/docker-compose.yml` starts a throwaway Rocket.Chat 8.9.0 with MongoDB on port 3300. Without a license the app installs there but cannot be enabled.

## Documentation

- [docs/FEATURES.md](docs/FEATURES.md): Claude Tag features and how each maps to Rocket.Chat
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): how the app works inside Apps-Engine: sessions, the event pump, storage, jobs, security boundaries
- [docs/ADMIN.md](docs/ADMIN.md): requirements, installation, settings, per-channel configuration, connectors, spend, admin commands, troubleshooting
