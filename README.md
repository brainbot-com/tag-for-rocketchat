# tag-for-rocketchat

Claude Tag, for Rocket.Chat. Tag `@claude` in a channel, a thread or a DM and hand it work: questions about the channel's history, summaries, documents from long threads, data questions, code fixes, recurring jobs. Claude answers in a thread under your message, keeps a live checklist while it works, and anyone in the thread can reply to steer it.

This is a self-hosted bridge between a Rocket.Chat server and [Claude Managed Agents](https://platform.claude.com/docs/en/managed-agents/overview). It reproduces the behaviour of [Claude Tag](https://claude.com/docs/claude-tag/overview) (Claude in Slack) on Rocket.Chat: two-tier sessions (a channel session that triages, one working session per thread), memory per place, routines, follows, cross-channel posting rules, approvals, spend limits and an audit log. It is tested against Rocket.Chat 8.9.0.

```
 Rocket.Chat 8.x  <-- REST + realtime (DDP) -->  bridge (this repo)  <-- events -->  Claude Managed Agents
   channels, threads, DMs                         routing, tools,                     agent loop, sandbox per
                                                  approvals, SQLite                   session, memory stores
```

## What it does

| You do | Claude does |
| --- | --- |
| `@claude what did we decide about the release?` in a channel | The channel session reads the channel and answers in a thread under your message. |
| `@claude investigate why checkout got slow` | Starts a working session in the thread: acknowledges, keeps a checklist edited in place, posts the result, attaches files it produced. |
| Reply in that thread (no tag needed) | Your reply steers the running work. Anyone in the thread can do this. |
| React with :octagonal_sign: or send `!stop` | Stops the current work. |
| `@claude every weekday at 9 summarize yesterday here` | Creates a routine (cron, minimum hourly) that runs with this room's access. |
| `@claude follow #incidents and tell me about outages` | Forwards new messages from that channel to this conversation. |
| `@claude post the summary in #announcements` | Posts there with an attribution line, under Claude Tag's rules for which rooms may post where. |
| DM Claude | A private working session with its own memory. |

Full mapping, including where Rocket.Chat forced a different design: [docs/FEATURES.md](docs/FEATURES.md).

## Commands

In channels start with `@claude`; in DMs and in threads Claude is working in, the command alone works.

| Command | What it does |
| --- | --- |
| `!help` | Usage and commands |
| `!status` | What Claude is doing here and what it cost, sent to you as a DM |
| `!stop` | Stop the current work in this thread (or react with :octagonal_sign:) |
| `!restart` | Start fresh; the next reply rereads the thread |
| `!fast on\|off` | Faster output in this thread, at a higher price |
| `!mute` / `!unmute` | In a thread: only answer when tagged. In a channel: mention-only |
| `!configure [participation <mode>]` | Show what Claude can reach here; change participation |
| `!routines [#channel]` | List routines, webhook triggers and follows (`!scheduled` works too) |
| `!fork [#channel] <request>` | Start a new thread that carries this thread's context |
| `!approve <id>` / `!deny <id>` | Answer an approval request (the buttons send these) |
| `!feedback <text>` | Send feedback to the admins (audit log) |

Participation modes per channel: `mention_only`, `auto` (Claude may answer untagged messages when clearly useful; stops reading after 100 messages or 10 days without involvement), `always_awake`, `thread_per_message` (every top-level message gets a working session).

## Quick start (self-hosted, Docker)

1. **Create the bot user** in Rocket.Chat (Administration > Users > New user): username `claude`, role `bot`. Create a personal access token for it. Step by step, including the permission the token needs: [docs/ADMIN.md](docs/ADMIN.md#1-create-the-bot-user).
2. **Configure**: copy `config.example.yaml` to `config.yaml` and `.env.example` to `.env`; fill in `ANTHROPIC_API_KEY`, `ROCKETCHAT_USER_ID`, `ROCKETCHAT_AUTH_TOKEN` and `ROCKETCHAT_PUBLIC_URL`.
3. **Run** next to Rocket.Chat: add the service from [`deploy/docker-compose.claude-tag.yml`](deploy/docker-compose.claude-tag.yml) to your compose file and `docker compose up -d claude-tag`. It reaches Rocket.Chat at `http://rc:3000` on the internal network and needs no public route.
4. On first start the bridge creates a Managed Agents environment and two agents and records their IDs in `state/anthropic.json`. Keep that volume.
5. **Invite** Claude: `/invite @claude` in a channel. It introduces itself.

Without Docker: Node 22.13 or later, then `npm ci && npm run build && npm start`.

## Costs and data

Managed Agents is a beta API. Each session is billed for tokens plus sandbox runtime, at list price, on the Anthropic account whose key you configure. Limits: `sessionBudgetUsd` (hard cap per session, enforced by the platform), `monthlySpendLimitUsd` per room and `spend.monthlyLimitUsd` for the server (enforced by the bridge from reported session cost). Session histories stay in your Anthropic workspace until deleted; the bridge archives sessions it replaces when `archiveOnRestart` is on. Memory stores live in the same workspace.

What leaves your server: the messages Claude is asked to handle, the thread or channel context it reads (only rooms it is a member of), files people attach for it, and tool results. Rocket.Chat credentials never leave the bridge: Claude reads and posts through tools the bridge executes.

## Development

```bash
npm ci
npm test            # unit and flow tests (fake runtime, in-memory Rocket.Chat double)
npm run typecheck
```

End-to-end against a real Rocket.Chat 8.9.0 in Docker, with the fake runtime (no model calls):

```bash
docker compose -f e2e/docker-compose.yml -p tag-e2e up -d
```

```bash
npm run build && npm run e2e
```

Behind a TLS-intercepting proxy, Rocket.Chat cannot reach its cloud and blocks messaging (`restricted-workspace`); add `-f e2e/docker-compose.proxy-ca.yml` with `EXTRA_CA_FILE` pointing at the proxy CA.

## Documentation

- [docs/FEATURES.md](docs/FEATURES.md): Claude Tag features and how each maps to Rocket.Chat
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): components, session model, event flow, storage, security boundaries
- [docs/ADMIN.md](docs/ADMIN.md): installation on Rocket.Chat 8.x, configuration, connectors, spend, admin API, troubleshooting
