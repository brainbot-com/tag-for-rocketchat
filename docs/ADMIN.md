# Administration

Installation on a self-hosted Rocket.Chat 8.x, configuration, connectors, spend, the admin API and troubleshooting.

## 1. Create the bot user

In Rocket.Chat, as an admin:

1. **Administration > Users > New user**: username `claude`, name `Claude`, any email you control, a strong password, **Verified** on, **Join default channels** off, roles: `bot` (remove `user`).
2. **Administration > Permissions**: give the `bot` role **Create Personal Access Tokens** (`create-personal-access-tokens`). You can remove it again after step 3.
3. Log in as `claude` in a private browser window, open **My Account > Personal Access Tokens**, create a token with **Ignore Two Factor Authentication** checked, and copy the token and the user ID. Put them in `.env` as `ROCKETCHAT_AUTH_TOKEN` and `ROCKETCHAT_USER_ID`.

A token avoids email two-factor prompts, which Rocket.Chat may enable automatically for new accounts and which would block a password login. Using the password (`ROCKETCHAT_PASSWORD`) works too when two-factor authentication is off for the account.

Optional: to show the task next to Claude's name ("Claude [fixing the deploy]"), give the `bot` role **message-impersonate** and set `rocketchat.useAliases: true`.

## 2. Configure

Copy `config.example.yaml` to `config.yaml` and `.env.example` to `.env`. The essentials:

| Setting | Meaning |
| --- | --- |
| `rocketchat.url` | How the bridge reaches Rocket.Chat. In the same compose project: `http://rc:3000`. |
| `rocketchat.publicUrl` | The `ROOT_URL` people use, for links Claude posts. |
| `ANTHROPIC_API_KEY` | Key of the Anthropic workspace that will run and bill the sessions. |
| `anthropic.defaultModel` | Model for all sessions unless a scope sets `model`. |
| `defaults`, `bundles`, `channels`, `directMessages`, `groupDirectMessages` | Scopes. Each can set participation, model, effort, connectors (`mcpServers`, `vaultIds`), `repositories`, `skills`, web tools, budgets, `instructions`, `enabled`. Channel keys are `#name`, `name` or the room ID. Later scopes override earlier ones; connector lists are merged by name. |
| `access` | Roles allowed (empty: everyone except guests), allow and block lists, guests, who may answer approvals. |
| `spend.monthlyLimitUsd` | Monthly cap for the whole server. |
| `http.adminToken` | Enables the admin API. |
| `http.publicUrl` | Enables webhook triggers; the base URL senders will call. |

Config is read at start; restart the bridge after editing. Channel sessions pick up the new settings on their next message (their configuration hash changed); running thread sessions keep theirs until `!restart`.

## 3. Run next to Rocket.Chat

Add the service from `deploy/docker-compose.claude-tag.yml` to the compose file that runs `rc` and `mongo`, adjust the paths, then:

```bash
docker compose up -d --build claude-tag
```

```bash
docker compose logs -f claude-tag
```

On first start the bridge creates a Managed Agents environment (network policy from `anthropic.environment`) and two agents, and writes their IDs to `state/anthropic.json`. Later starts reuse them; when a new version of the bridge changes an agent's definition, the agent is updated in place. `npm run setup` does the same without starting the bridge.

Then invite Claude where it should work: `/invite @claude` in a channel. People can DM it right away.

The service needs no public route. Only if you use webhook triggers, expose `/hooks/*` (and nothing else) and set `http.publicUrl`. With caddy-docker-proxy, labels on the `claude-tag` service like these add the route to an existing site:

```yaml
labels:
  caddy: chat.example.com
  caddy.2_handle: /hooks/*
  caddy.2_handle.reverse_proxy: "{{upstreams 8080}}"
```

## 4. Connectors, repositories and skills

- **MCP servers**: list them under `mcpServers` in a scope or bundle. Credentials go into a Managed Agents vault (one credential per MCP server URL), and the vault ID goes under `vaultIds`. See the [vaults documentation](https://platform.claude.com/docs/en/managed-agents/vaults). `permission: always_ask` (the default) posts an approval request in the thread before each call; `auto` and `always_allow` run without asking.
- **Repositories**: `repositories: [{ url, tokenEnv }]` mounts a GitHub repository in the sandbox of working sessions; `tokenEnv` names the environment variable with a token for it. Use a fine-grained token limited to the repositories and permissions Claude needs.
- **Skills**: `skills: [{ type: anthropic, skill_id: xlsx }]` or custom skills by ID.
- **Web**: `webSearch`, `webFetch`, and `webAllowedDomains` to restrict them.
- **Sandbox network**: `anthropic.environment.networking: limited` with `allowedHosts` controls what code in the sandbox can reach. To use a different environment for some rooms, create it in the Claude Console and set `environmentId` in that scope.

Ask Claude "what can you access from this channel?" or send `@claude !configure` to see what a room has.

## 5. Spend

- `sessionBudgetUsd`: hard cap per session, enforced by Managed Agents. When reached, the session pauses, the thread is told, and the next reply starts a fresh session.
- `monthlySpendLimitUsd` per scope and `spend.monthlyLimitUsd` for the server: the bridge stops starting new work in that room (or anywhere) for the rest of the calendar month and says so in the thread.
- Spend is the list-price cost Managed Agents reports for each session, recorded per room and month. `GET /admin/usage` shows it; `!status` shows a room's figure.

## 6. Admin API

Enabled when `http.adminToken` is set. Send `Authorization: Bearer <token>`.

| Request | Returns |
| --- | --- |
| `GET /healthz` | Liveness (no token needed) |
| `GET /admin/audit?room=<id>&limit=100&before=<ms>` | Audit log, newest first |
| `GET /admin/usage?month=YYYY-MM` | Spend per room and total |
| `GET /admin/sessions` | Active sessions with a trace link to the Claude Console |
| `POST /admin/sessions/<id>/stop` | Stop a session's current work |
| `POST /admin/sessions/<id>/close` | Close and archive a session |
| `GET /admin/routines` | All routines (secrets omitted) |
| `PATCH /admin/routines/<id>` | Body `{ "enabled": false }`, `{ "cron": "...", "timezone": "..." }`, `{ "title" }`, `{ "prompt" }` |
| `DELETE /admin/routines/<id>` | Delete a routine |
| `GET /admin/memory` | Memory stores per place |
| `GET /admin/memory/<storeId>` | Contents of a memory store |
| `GET /admin/approvals` | Pending approval requests |

Example:

```bash
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" http://localhost:8080/admin/usage
```

## 7. Backups and upgrades

Back up the two volumes: `data/` (SQLite: routines, approvals, audit log, thread-to-session mapping) and `state/` (agent and environment IDs). To upgrade, pull the new version and rebuild; agents are updated in place on start when their definition changed.

## 8. Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| Claude never answers in a channel | The bot is not a member (`/invite @claude`), the room is `enabled: false`, or the person lacks access (they get a DM saying so). Check `docker compose logs claude-tag`. |
| Login fails, or asks for a two-factor code | Use a personal access token created with **Ignore Two Factor Authentication** (section 1). |
| Every post fails with `restricted-workspace` | Rocket.Chat 7+ restricts messaging on workspaces that cannot reach Rocket.Chat Cloud (air-gapped restriction). Make sure the Rocket.Chat container can reach `releases.rocket.chat` and the cloud, or register an air-gapped license. This affects people too, not only Claude. |
| Uploads from Claude fail | Check **Administration > File Upload**: uploads enabled, maximum size, and allowed media types. |
| An approval never resolves | Requests expire after `sessions.approvalTimeoutMinutes`; with `access.approvals: requester` only the person who started the work can answer. |
| Answers are slow to start | The first message in a thread creates a session and a sandbox; later replies in the same thread are faster. |
| Costs higher than expected | Check `GET /admin/usage`; set `sessionBudgetUsd` and monthly limits; use `mention_only` in busy channels so untagged messages are not read; lower `effort` for rooms that need quick answers. |
