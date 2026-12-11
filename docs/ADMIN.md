# Administration

## Requirements

- **Rocket.Chat 7.0 or later**, tested on 8.9.0.
- **A Starter, Pro or Enterprise plan.** Since Rocket.Chat 7.0, workspaces on the free Community edition cannot enable private apps (apps uploaded as a zip rather than installed from the Marketplace). The app installs there but stays disabled with the status "license-prevented", and updating it fails with `Cannot_Update_Exempt_App`. The Starter plan is free for small workspaces. Sources: [Private apps](https://docs.rocket.chat/rocketchat-private-apps), [Apps FAQ](https://docs.rocket.chat/docs/rocketchat-apps-faq), [Starter plan announcement](https://forums.rocket.chat/t/introducing-the-starter-plan-free-access-to-premium-features-for-limited-scale-use/18736).
- **Apps enabled** on the server (Administration > Settings > Apps) and the server allowed to make outbound HTTPS requests to `api.anthropic.com`.
- **An Anthropic API key** with access to Claude Managed Agents. Usage is billed to that key's account.

## Install and update

Build the package: `npm ci && npm run package` writes `app/dist/claude_<version>.zip`.

**From the admin UI**: Administration > Apps > Private Apps > Upload private app, choose the zip, accept the permissions it asks for, then enable it if it is not enabled already.

**From a shell** (CI or scripted installs):

```bash
RC_URL=https://chat.example.com RC_USER_ID=<admin user id> RC_TOKEN=<personal access token> npm run deploy
```

`RC_USER` and `RC_PASSWORD` work instead of a token. The script builds the package, installs or updates the app, grants the permissions listed in `app/app.json` and enables the app. Uploading the zip to `POST /api/apps` yourself is not enough: without the `permissions` form field the app is installed with no permissions and cannot read messages or post. Flags: `--skip-package` to upload the existing zip, `--no-enable` to leave the app disabled.

Updates keep the app's settings and data (sessions, routines, memory store IDs, audit log). Uninstalling the app removes it and its data from Rocket.Chat; sessions and memory stores in your Anthropic workspace stay there.

Check the install: `GET <Site_Url>/api/apps/public/<app id>/health` returns `{"ok":true,"version":...,"runtime":...,"activeSessions":...}`. The app ID is `d178b337-0343-4d16-a3de-98f70972b176`.

## First steps

1. Administration > Apps > Claude > Settings: paste the **Anthropic API key** and save. The first session creates a Managed Agents environment named `rocketchat-claude` and two agents (one for channel sessions, one for working sessions); the app stores their IDs and updates the agents when a new app version changes their definition.
2. In a channel: `/invite @claude.bot`. Claude introduces itself with what it can reach there.
3. DM `@claude.bot` to try it privately.

To have Claude answer to `@claude` instead of `@claude.bot`, create a user `claude` with the `bot` role, set **Post as user** to `claude`, and add that user to rooms instead. Claude then listens for mentions of that user and posts as it.

## Settings

Administration > Apps > Claude > Settings. Changes apply within 30 seconds. Running working sessions keep the configuration they started with; a channel session is replaced on its next message when the room's configuration changed.

**Anthropic**

| Setting | Default | Notes |
| --- | --- | --- |
| Anthropic API key | (empty) | Required. Only admins can read app settings. |
| Model | `claude-opus-5-5` | Default model for every room. |
| Effort for working sessions | high | low, medium, high, xhigh, max |
| Effort for channel sessions | low | The triage sessions that read channel messages. |
| Allow fast mode | on | Lets people use `/claude fast on`. |
| Budget per session (USD) | 0 (none) | Enforced by Managed Agents: the session stops when it has cost this much. |
| Monthly spend limit (USD) | 0 (none) | For the whole server. New work is refused once reached. |
| Environment ID | (empty) | Use an existing Managed Agents environment (`env_...`) instead of creating one. |
| Sandbox networking | limited | For the environment the app creates: limited (package managers, MCP servers and the allowed hosts) or unrestricted. |
| Allowed hosts | (empty) | Comma-separated hosts the sandbox may reach with limited networking. |
| Claude Console workspace | default | Used to build session trace links in `/claude status` and `/claude admin sessions`. |

The networking settings only apply when the app creates the environment, which it does once. To change them later, create an environment in the Claude Console and enter its ID.

**Behavior**

| Setting | Default | Notes |
| --- | --- | --- |
| Default participation | auto | mention_only, auto, always_awake, thread_per_message. Per channel in the JSON below or by members. |
| Channel sessions | on | Off: no channel-level triage; every mention starts a working thread directly. |
| Instructions for every room | (empty) | Added to every session's context. |
| Web search, Web fetch | off | Built-in web tools for working sessions. |
| Allowed web domains | (empty) | Comma-separated; limits web search and fetch when set. |
| Posting into other channels | on | Cross-posting under the rules in [FEATURES.md](FEATURES.md#other-channels-and-access). |
| Channel members can change participation | allow | block: participation is set by admins only (in the JSON), and only the creator of a routine can change it from the panel. |
| Introduction when added to a channel | detailed | detailed, short or off. |

**Identity**

| Setting | Default | Notes |
| --- | --- | --- |
| Post as user | (empty) | Username of an existing bot user to post as and be mentioned by. Empty: the app's own user, `claude.bot`. |
| Display name | Claude | |
| Show the task next to the name | on | Replies show as "Claude [task]". Uses message aliases, which need the `message-impersonate` permission; the `bot` and `app` roles have it by default. |

**Access**

| Setting | Default | Notes |
| --- | --- | --- |
| Allowed roles | (empty) | Comma-separated Rocket.Chat roles. Empty: everyone who is not blocked. |
| Allowed users | (empty) | Usernames that may always use Claude. |
| Blocked users | (empty) | Usernames that may never use Claude. |
| Allow guests | off | Users with the `guest` role are refused unless this is on. |
| Who can approve tool calls | anyone | anyone in the room, or only the person who started the work. |

Bot users never hand Claude work, but their messages are part of the context Claude reads.

**Tuning**: channel session idle timeout (60 minutes) and maximum age (24 hours), approval timeout (60 minutes), batching delay for untagged messages (15 seconds), auto mode stops reading after 100 messages or 10 days without involvement, minimum routine interval (60 minutes), follow expiry (7 days).

**Advanced**: the per-channel JSON below, and **Runtime**: `managed-agents`, or `fake` for testing without model calls (a scripted stand-in that acknowledges requests and exercises the checklist, files and tools).

## Per-channel configuration

**Advanced configuration (JSON)** layers settings the way Claude Tag does: server defaults (the settings above), then `defaults`, then the room's block (`channels`, `directMessages` or `groupDirectMessages`). A block can pull in named `bundles` first.

If the JSON has an error, all of it is ignored until the error is fixed. The errors are written to the app log, and admins see them in `/claude configure`.

```json
{
  "bundles": {
    "engineering": {
      "repositories": [
        { "url": "https://github.com/acme/api", "token": "github_pat_...", "branch": "main" }
      ],
      "mcpServers": [
        { "name": "linear", "url": "https://mcp.linear.app/mcp", "permission": "always_ask" }
      ],
      "vaultIds": ["vlt_..."],
      "webSearch": true
    }
  },
  "defaults": {
    "instructions": "We are Acme. Answer in English unless asked otherwise."
  },
  "channels": {
    "#eng": { "bundles": ["engineering"], "participation": "auto" },
    "#incidents": { "bundles": ["engineering"], "participation": "always_awake", "effort": "xhigh" },
    "#announcements": { "enabled": false },
    "#random": { "participation": "mention_only", "memberEdits": "block", "monthlySpendLimitUsd": 50 }
  },
  "directMessages": { "bundles": ["engineering"] },
  "groupDirectMessages": { "participation": "mention_only" }
}
```

Channel keys may be `#name`, `name` or the room ID. Keys a block may set:

| Key | Type | Meaning |
| --- | --- | --- |
| `enabled` | boolean | false: Claude does not work in the room and says so when tagged. |
| `bundles` | list of names | Bundles to apply first, in order. |
| `model`, `effort`, `routerEffort` | string | Model, and effort for working and channel sessions. |
| `allowFastMode` | boolean | |
| `participation` | mode | mention_only, auto, always_awake, thread_per_message |
| `instructions` | string | Added to the instructions of outer scopes, not replacing them. |
| `mcpServers` | list | `{name, url, permission}`; permission is `always_ask` (default), `auto` or `always_allow`. Credentials come from vaults. |
| `vaultIds` | list | Managed Agents vaults with credentials for MCP servers and the sandbox. |
| `repositories` | list | `{url, token, branch?, mountPath?}`: GitHub repositories mounted in the sandbox. |
| `skills` | list | `{type: "anthropic" or "custom", skill_id, version?}` |
| `environmentId` | string | Run this room's sessions in another Managed Agents environment. |
| `webSearch`, `webFetch` | boolean | |
| `webAllowedDomains` | list | |
| `sessionBudgetUsd`, `monthlySpendLimitUsd` | number | Per session, and per room per month. |
| `memberEdits` | allow or block | block locks the room's participation for members. |
| `allowCrossChannelPosting` | boolean | |

Lists merge across scopes (an MCP server, repository or skill with the same name, URL or ID is replaced); other keys override. A participation mode set by members with `/claude configure` or the panel takes precedence over the JSON until they set it back to `default`.

Members can see what a room reaches with `/claude configure`, the Claude panel, or by asking "what can you access here?". Repository tokens and vault contents are never shown.

## Connectors and approvals

MCP servers are configured per scope with a permission:

- `always_ask`: each call posts an approval request in the thread with Approve and Deny buttons. Requests expire after the approval timeout. With "Who can approve tool calls" set to requester, only the person who started the work can answer.
- `auto` and `always_allow`: calls run without asking.

Credentials for MCP servers live in Managed Agents vaults (create them in the Claude Console or with the API) and are referenced by `vaultIds`.

## Webhook triggers

When someone asks Claude to create a webhook trigger, Claude answers with a URL and a secret:

```bash
curl -X POST "<Site_Url>/api/apps/public/d178b337-0343-4d16-a3de-98f70972b176/routines/<routine id>" \
  -H "X-Routine-Secret: <secret>" -H "Content-Type: application/json" -d '{"status":"failed"}'
```

Answers: 202 accepted, 401 wrong or missing secret, 404 unknown trigger, 409 the trigger is paused. The body (up to 20,000 characters) is handed to the run as data, not as instructions. `<Site_Url>` is Administration > Settings > General > Site URL; the endpoint must be reachable from wherever the webhook is sent.

## Spend

Each session's cost comes from Managed Agents and is added to the room's monthly total. Limits:

- **Budget per session**: enforced by Managed Agents.
- **Monthly limit for the server** and **per room** (`monthlySpendLimitUsd`): checked before new work starts; work already running finishes.

`/claude status` and the Claude panel show a room's spend this month. `/claude admin usage [YYYY-MM]` shows the server's total and the rooms.

## Admin commands

For users with the Rocket.Chat `admin` role; answers are visible only to the admin who asked.

| Command | What it does |
| --- | --- |
| `/claude admin usage [YYYY-MM]` | Spend this month (or the given month), server total and per room |
| `/claude admin audit [#room] [n]` | The last n audit entries (default 30, at most 100), server-wide or for a room |
| `/claude admin sessions` | Active sessions: kind, room, title, requester, start, cost, ID and trace link |
| `/claude admin close <session id>` | Stop and archive a session |
| `/claude admin memory [store name]` | List memory stores, or the files in one |

The audit log records session starts and closes, commands, approvals, cross-posts, routine changes, participation changes and feedback. Entries are kept for six months.

## Logs

Administration > Apps > Claude > Logs shows the app's log: sessions created, poll failures, Managed Agents errors, configuration errors.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| App status "license-prevented" or disabled after upload | The workspace has no license that allows private apps. Activate Starter, Pro or Enterprise. |
| `Cannot_Update_Exempt_App` on update | Same cause: on Community, an installed private app cannot be updated. |
| Claude never reacts to messages | The app was installed without permissions (REST upload without the `permissions` field): reinstall from the admin UI or with `npm run deploy`. Also check that Claude is a member of the room. |
| "Claude isn't set up yet" | The Anthropic API key is missing in the app settings. |
| "the API key was refused" | The key is wrong, revoked, or its workspace has no Managed Agents access. The app log has the API's answer. |
| Replies show `claude.bot` without the task title | The posting user lacks `message-impersonate`: add the permission to its role, or turn off "Show the task next to the name". |
| Files from Claude appear at the top of the channel | Rocket.Chat posts app uploads at the top level; the app reposts each file inside the thread and removes the top-level copy. If that fails, the file stays at the top level, Claude links to it from the thread, and the log says why. |
| Webhook answers 404 with a Rocket.Chat error page | The app is disabled, or the URL points at another server. |

## Limits

- **One Rocket.Chat instance.** Locks, poll pacing and some caches live in the app process. Several Rocket.Chat instances behind a load balancer each run the app; this is not tested and may duplicate work or replies.
- **Polling, not streaming.** Apps-Engine stops any app call after 30 seconds, so the app cannot hold an event stream open. A scheduler job polls active sessions every second for the first minute, every 2 seconds up to five minutes and every 4 seconds after that, in runs of 18 seconds. Expect replies about a second after Claude writes them.
- **No catch-up.** Messages sent while the app is disabled are not processed later.
