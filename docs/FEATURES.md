# Claude Tag features on Rocket.Chat

This maps each documented Claude Tag behaviour to what the Rocket.Chat app does, and says where Rocket.Chat needed a different design. Sources: the public Claude Tag documentation (overview, how it works, getting started, commands, when Claude responds, memory, proactivity).

Legend: **Same** works as in Claude Tag. **Adapted** same intent, different mechanics. **Not yet** not implemented.

## Talking to Claude

| Claude Tag | Here | Status |
| --- | --- | --- |
| Tag @Claude in a channel; it replies in a thread under the message | Same, with `@claude.bot` (the app's user) or a bot user you choose. A :eyes: reaction marks pickup. | Same |
| Tag in an existing thread; Claude reads the thread first | The thread (root plus the last 30 replies) is handed to the new session. | Same |
| Once Claude is in a thread you don't need to tag it again | Replies in a thread with a running session go to it. In a thread Claude answered before, the next reply starts a session there again. `mute` limits a thread to tagged messages. | Same |
| Anyone in the thread can steer | Same. Replies are delivered while Claude works; if Claude is paused on an approval, they queue and are delivered right after. | Same |
| Live progress checklist | `update_checklist` tool; one message edited in place. | Same |
| Stop button | A real Stop button on the checklist message, plus `/claude stop` and a :octagonal_sign: reaction on any of Claude's messages. | Same |
| Working indicator | Rocket.Chat's "is typing" indicator in the room while Claude works. | Same |
| Footer with model and help | Appended to the final reply of each turn (`_model · /claude help_`). | Same |
| Per-task display name ("Claude [task]") | Message alias on replies, e.g. "Claude [fixing the deploy]". | Same |
| Ephemeral "only you can see this" replies | Slash command answers, `status`, admin views and access notices are ephemeral. | Same |
| Message shortcut ("Ask Claude" on a message) | **Ask Claude** in the message menu opens a dialog; Claude works in that message's thread with the message as context. | Same |
| App Home with settings | The **Claude** panel in each room's header: access, working threads, channel session, routines with Pause, Resume and Delete, participation, spend. | Adapted |
| DMs with Claude | One working session per DM; `/claude restart` starts over. | Same |
| Group DMs | Tag Claude in the group DM; it works in a thread under the message. Memory is private to that group DM. | Same |
| Edits to a message Claude is handling | Sent to the session as a note (a mid-session system message where the model supports it). | Same |
| Deleting the thread root | Closes and archives the thread's session, including Rocket.Chat's "message removed" stub for roots that have replies. | Same |
| Files and images people share | Read from Rocket.Chat's file storage, mounted in the sandbox under `/mnt/session/uploads/`; images and PDFs are also shown to the model directly. | Same |
| Files Claude produces | Anything written to `/mnt/session/outputs/` is uploaded into the thread when the turn ends. | Same |

## How Claude decides to respond

| Claude Tag | Here | Status |
| --- | --- | --- |
| Channel-level session that triages, separate working sessions per thread | Same two-tier model. The channel session (low effort) chooses per message: answer in one reply, start a working session in the thread, hand the message to a running thread, or nothing. Working sessions get the sandbox and the room's connectors. The channel session is replaced after an hour idle, after 24 hours, or when the room's configuration changes. | Same |
| Participation: mention only / auto / always awake | Per channel, set by admins (app setting or per-channel JSON) or by members with `/claude configure`, the panel or `configure participation <mode>`. Admins can lock it per channel. Untagged messages are batched (15 s) before the channel session sees them. | Same |
| Thread per message | `thread_per_message` starts a working session for every top-level message. | Same |
| Auto mode goes quiet when ignored | Stops reading untagged messages after 100 messages or 10 days without a mention or a reply from Claude; a mention wakes it. | Same |
| Intro when added to a channel | Posted once when Claude is added, with what it can reach there (detailed), a short version, or off. | Same |

## Memory

| Claude Tag | Here | Status |
| --- | --- | --- |
| Channel memory and workspace memory | Managed Agents memory stores: one per channel and one for the server (`workspace-notes`), created on first use and mounted under `/mnt/memory/`. | Same |
| Public channel: channel notes and workspace notes read-write | Same. | Same |
| Private channel: workspace notes read-only | Same. | Same |
| DMs and group DMs: private notes only | Same: a store per DM or group DM, nothing shared. | Same |
| "Remember for this channel" and "what do you remember?" | Claude reads and writes the notes directly. Admins can list stores and contents with `/claude admin memory`. | Same |

## Routines and follows

| Claude Tag | Here | Status |
| --- | --- | --- |
| Scheduled routines | `create_routine` with a cron expression and IANA timezone, at most hourly (configurable). Each run posts "Routine: title" and works in a thread under it, or in the thread where it was created. Runs on Rocket.Chat's app scheduler. | Same |
| Manage routines from chat | Ask Claude to list, pause, resume, reschedule, change or delete; `/claude routines` lists them; the panel has Pause, Resume and Delete buttons. | Same |
| Event triggers | Webhook triggers: Claude creates one and gives you a URL on your Rocket.Chat server and a secret for CI, GitHub, monitoring and so on. The payload is passed to the run as data. | Adapted |
| Follow a channel | New messages in a followed public channel are forwarded (batched) to the conversation that set up the follow. Follows set from a thread end after the thread is quiet for 7 days. | Same |

## Other channels and access

| Claude Tag | Here | Status |
| --- | --- | --- |
| Read other public channels Claude is in | Reading history and threads, searching, listing channels. Private rooms and DMs are readable only from inside themselves. | Same |
| Post into another channel | Public channel origin: into other public channels Claude is in, with an attribution line linking back. Private channel and group DM origin: not allowed. 1:1 DM origin: each post approved by the person first, with buttons. | Same |
| Replies to a cross-post reach the original conversation | Same. | Same |
| Who can use Claude | By Rocket.Chat role, allow list and block list; guests excluded unless allowed. | Same |
| Connector access per channel | MCP servers, repositories, web search and fetch, skills and vaults per channel, DM type or bundle. `/claude configure`, the panel and "what can you access here?" explain what a room can reach. | Same |
| Tool approvals | MCP servers default to asking before each call. The request appears in the thread with Approve and Deny buttons; requests expire after an hour. Approvals can be limited to the person who started the work. | Same |
| Spend controls | Per-session budget (enforced by the platform), monthly limits per room and for the server. `/claude status` and the panel show a room's spend; `/claude admin usage` the server's. | Same |
| Audit log | Session starts and closes, commands, approvals, cross-posts, routine changes, participation changes and feedback are recorded; `/claude admin audit [#room]` shows them. | Same |

## Commands

| Claude Tag | Here | Status |
| --- | --- | --- |
| `/claude help`, `status`, `stop`, `restart`, `mute`, `fast`, `configure`, `feedback`, scheduled tasks | `/claude` with the same subcommands, plus `panel`, `routines`, `fork`, `approve`, `deny` and `admin`. `@claude.bot !<command>` in a message also works. | Same |
| Fork a thread | `/claude fork [#channel] <request>` starts a new thread, here or in another channel, carrying this thread's context. | Same |
| Fast mode | `/claude fast on` restarts the thread's session with fast output; it rereads the thread. | Same |

## Differences that come from Rocket.Chat

- **Mentions**: the app's own user is `claude.bot` (Rocket.Chat names app users `<app>.bot`). To be mentioned as `@claude`, create a bot user `claude`, add it to rooms, and set "Post as user" to it.
- **License**: private apps need a Starter, Pro or Enterprise plan on Rocket.Chat 7.0 and later.
- **Event delivery**: an Apps-Engine call may run for at most 30 seconds, so the app polls each active session's events (every second while it works, slower after a few minutes) instead of holding a stream open. Replies arrive about a second later than with a stream.

## Not implemented yet

- Live previews while Claude is still writing a long message (Claude posts whole messages).
- Catch-up of messages sent while the app was disabled.
- Per-user OAuth for connectors (each person connecting their own account). Connector credentials are per room or bundle through Managed Agents vaults.
- Several Rocket.Chat instances behind a load balancer are not tested; see [ADMIN.md](ADMIN.md#limits).
