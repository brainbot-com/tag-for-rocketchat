# Claude Tag features on Rocket.Chat

This maps each documented Claude Tag behaviour to what this bridge does on Rocket.Chat, and says where Rocket.Chat required a different design. Sources: the public Claude Tag documentation (overview, how it works, getting started, commands, when Claude responds, memory, proactivity).

Legend: **Same** works as in Claude Tag. **Adapted** same intent, different mechanics. **Not yet** not implemented.

## Talking to Claude

| Claude Tag | Here | Status |
| --- | --- | --- |
| Tag @Claude in a channel; it replies in a thread under the message | Same. A 👀 reaction marks pickup. | Same |
| Tag in an existing thread; Claude reads the thread first | The thread (root plus the last 30 replies, configurable) is handed to the new session. | Same |
| Once Claude is in a thread you don't need to tag it again | Replies in a thread with a running session go to it. In a thread Claude answered before, the next reply restarts a session there. `!mute` limits a thread to tagged messages. | Same |
| Anyone in the thread can steer | Same. Replies are delivered while Claude works; if Claude is paused on an approval, they queue and are delivered right after. | Same |
| Live progress checklist | `update_checklist` tool; the checklist is one message edited in place, with a stop hint while running. | Same |
| Stop button | Rocket.Chat bots cannot add interactive buttons that call back without a Rocket.Chat App. Stop with `!stop` in the thread or a :octagonal_sign: reaction on any of Claude's messages. | Adapted |
| Typing / working indicator | The realtime "is typing" indicator in the thread, refreshed every few seconds while working. | Same |
| Footer with model and help | Appended to the final reply of each turn (`_model · !help_`). | Same |
| Per-task display name ("Claude [task]") | Optional message alias (`useAliases`), which needs the `message-impersonate` permission. Off by default. | Adapted |
| Ephemeral "only you can see this" replies | Rocket.Chat has no ephemeral messages for bots. `!status` and access-denied notices arrive as a DM. | Adapted |
| DMs with Claude | A working session per DM conversation; threads inside a DM get their own sessions. | Same |
| Group DMs | Tag Claude in the group DM; it works in a thread under the message. Memory is private to that group DM. | Same |
| Edits to a message Claude is handling | Sent to the session as a note (a mid-session system message where the model supports it, otherwise a short user message). | Same |
| Deleting the thread root | Closes and archives the thread's session. Rocket.Chat 8.x keeps a deleted root that has replies as a "message removed" stub; both forms are handled. | Same |
| Files and images people share | Downloaded from Rocket.Chat, mounted in the sandbox under `/mnt/session/uploads/`; images and PDFs are also shown to the model directly. | Same |
| Files Claude produces | Anything written to `/mnt/session/outputs/` is uploaded to the thread when the turn ends. | Same |

## How Claude decides to respond

| Claude Tag | Here | Status |
| --- | --- | --- |
| Channel-level session that triages top-level messages, separate working sessions per thread | Same two-tier model. The channel session (low effort, file tools only for memory) chooses per message: answer in one reply, start a working session in the thread, hand the message to a running thread, or nothing. Working sessions get the sandbox and the room's connectors. The channel session is replaced after an hour idle, after 24 hours, or when the room's configuration changes. | Same |
| Participation: mention only / auto / always awake | `mention_only`, `auto`, `always_awake`, per channel, set by admins in config or by members with `!configure participation <mode>` (admins can lock this per channel with `memberEdits: block`). Untagged messages are batched (15 s debounce) before the channel session sees them. | Same |
| Thread per message | `thread_per_message` starts a working session for every top-level message. | Same |
| Auto mode goes quiet when ignored | Stops reading untagged messages after 100 messages or 10 days without a mention or a reply from Claude; a mention wakes it. | Same |
| Intro when added to a channel | Posted once when the bot joins, with what Claude can reach there (`intro: detailed`), a short version, or off. | Same |

## Memory

| Claude Tag | Here | Status |
| --- | --- | --- |
| Channel memory and workspace memory | Managed Agents memory stores: one per channel (`channel-<name>`) and one for the server (`workspace-notes`), created on first use and mounted under `/mnt/memory/`. | Same |
| Public channel: channel notes read-write, workspace notes read-write | Same. | Same |
| Private channel: workspace notes read-only | Same. | Same |
| DMs and group DMs: private notes only | Same: a store per DM or group DM, nothing shared. | Same |
| "Remember for this channel ..." and "what do you remember?" | The channel session reads and writes the notes directly. Admins can list stores and their contents with the admin API. | Same |

## Routines and follows

| Claude Tag | Here | Status |
| --- | --- | --- |
| Scheduled routines | `create_routine` with a cron expression and IANA timezone, at most hourly (configurable). Each run posts "Routine: title" and works in a thread under it, or in the thread where it was created (`report_in: thread`). | Same |
| Manage routines from chat | List, pause, resume, reschedule, change and delete from the room they belong to; `!routines` lists them. | Same |
| Event triggers | Webhook triggers: Claude creates one and gives you a URL and secret for CI, GitHub, monitoring and so on. The payload is passed to the run as data. Needs `http.publicUrl` and a public route to `/hooks/*` only. | Adapted |
| Follow a channel | New messages in a followed public channel are forwarded (batched) to the conversation that set up the follow. Follows set from a thread end after the thread is quiet for 7 days. | Same |

## Other channels and access

| Claude Tag | Here | Status |
| --- | --- | --- |
| Read other public channels Claude is in | `read_channel_history`, `read_thread`, `search_messages`, `list_channels`. Private rooms and DMs are readable only from inside themselves. | Same |
| Post into another channel | Public channel origin: into other public channels Claude is in, with an attribution line linking back. Private channel and group DM origin: not allowed. 1:1 DM origin: each post approved by the person first. | Same |
| Replies to a cross-post reach the original conversation | Same. | Same |
| Who can use Claude | By Rocket.Chat role, allow list and block list; guests excluded unless allowed. | Same |
| Connector access per channel | MCP servers, repositories, web search and fetch, and skills are configured per channel, DM type or bundle. `!configure` and the `describe_access` tool explain what a room can reach. | Same |
| Tool approvals | MCP servers default to asking before each call. The request appears in the thread with Approve and Deny buttons (which send `!approve id` / `!deny id`); requests expire after an hour. `access.approvals: requester` limits answers to the person who started the work. | Same |
| Spend controls | Per-session budget (enforced by the platform), monthly limits per room and for the server (enforced by the bridge), `!status` and the admin API show spend. | Same |
| Audit log | Every session start and close, command, approval, cross-post, routine change and feedback is recorded; read it with `GET /admin/audit`. | Same |

## Commands

| Claude Tag | Here | Status |
| --- | --- | --- |
| `/claude help`, `status`, `stop`, `restart`, `mute`, `fast`, `configure`, `feedback`, scheduled tasks | `!help`, `!status`, `!stop`, `!restart`, `!mute` / `!unmute`, `!fast on\|off`, `!configure`, `!feedback`, `!routines` (`!scheduled`). Rocket.Chat slash commands can only be added by a Rocket.Chat App, so commands are `!` messages (prefixed with the mention in channels). | Adapted |
| Fork a thread | `!fork [#channel] <request>` starts a new thread, here or in another channel, carrying this thread's context. | Same |
| Fast mode | `!fast on` restarts the thread's session with fast output; it rereads the thread. | Same |

## Not implemented yet

- Live progress previews while Claude is still writing a long message (Claude posts whole messages).
- Catch-up of messages sent while the bridge was offline. Messages that arrive during a reconnect are not replayed.
- Per-user OAuth for connectors (each person connecting their own account). Connector credentials are per room or bundle through Managed Agents vaults.
- A Rocket.Chat App front end (native slash commands, modal configuration, real interactive buttons). The bridge is a plain bot user so it works without installing apps.
