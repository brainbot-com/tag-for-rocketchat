/**
 * Custom (client-side) tools. Managed Agents emits `agent.custom_tool_use` for these;
 * the bridge executes them against Rocket.Chat and returns the result. Nothing in the
 * sandbox ever holds Rocket.Chat credentials.
 */
export interface CustomToolDef {
  type: "custom";
  name: string;
  description: string;
  input_schema: { type: "object"; properties: Record<string, unknown>; required?: string[]; additionalProperties?: boolean };
}

const str = (description: string) => ({ type: "string", description });
const int = (description: string) => ({ type: "integer", description });

function tool(name: string, description: string, properties: Record<string, unknown>, required: string[] = []): CustomToolDef {
  return { type: "custom", name, description, input_schema: { type: "object", properties, required, additionalProperties: false } };
}

const SHARED: CustomToolDef[] = [
  tool(
    "read_channel_history",
    "Read recent top-level messages of a Rocket.Chat room you are a member of. Omit `channel` for the current room. Private rooms and DMs can only be read from inside themselves.",
    {
      channel: str("Room name such as #general, or a room ID. Omit for the current room."),
      limit: int("How many messages, 1-100 (default 30)."),
      before: str("ISO timestamp: only messages before this time."),
      after: str("ISO timestamp: only messages after this time."),
    },
  ),
  tool("read_thread", "Read the root message and replies of a thread by its root message ID.", {
    thread_id: str("Root message ID of the thread."),
    limit: int("How many replies, 1-200 (default 50)."),
  }, ["thread_id"]),
  tool(
    "search_messages",
    "Keyword search over messages in public channels you can see (or one named room). Returns matches with room, author, time and message ID.",
    { query: str("Words to search for."), channel: str("Optional room name or ID to search in."), limit: int("Max results (default 20).") },
    ["query"],
  ),
  tool("list_channels", "List the public channels you are a member of, with member counts.", {}),
  tool("lookup_user", "Look up a Rocket.Chat user by username: display name, roles, active status, timezone offset.", {
    username: str("Username without @."),
  }, ["username"]),
  tool(
    "post_message",
    "Post a new message in another public channel you are a member of (or reply in one of its threads). The message gets an attribution line naming where the request came from. Replies to it are forwarded back to this conversation. From a 1:1 DM, a person must approve each post first.",
    {
      channel: str("Target room, e.g. #announcements."),
      text: str("Message text (Rocket.Chat markdown)."),
      thread_id: str("Optional root message ID to reply in a thread of the target room."),
    },
    ["channel", "text"],
  ),
  tool("add_reaction", "Add an emoji reaction to a message.", {
    message_id: str("Message ID."),
    emoji: str("Emoji shortcode, e.g. :white_check_mark:"),
  }, ["message_id", "emoji"]),
  tool(
    "create_routine",
    "Create a scheduled routine in this room: a job that runs on a cron schedule with this room's access. Minimum interval is one hour. Ask for the timezone if the person did not name one and none is known.",
    {
      title: str("Short name, e.g. 'Weekday standup summary'."),
      schedule_cron: str("5-field cron expression in the given timezone, e.g. '0 9 * * 1-5'."),
      timezone: str("IANA timezone, e.g. 'Europe/Berlin'."),
      prompt: str("Complete, self-contained instructions for each run, including the output format."),
      report_in: { type: "string", enum: ["thread", "channel"], description: "'thread' posts each run in the current thread; 'channel' starts a new top-level post per run (default)." },
    },
    ["title", "schedule_cron", "timezone", "prompt"],
  ),
  tool(
    "create_webhook_trigger",
    "Create a routine that runs when an external system POSTs to a webhook URL (e.g. CI, GitHub, monitoring). Returns the URL and secret to configure on the sender. The request body is appended to the prompt.",
    { title: str("Short name."), prompt: str("Instructions for each run; the webhook payload follows them.") },
    ["title", "prompt"],
  ),
  tool(
    "follow_channel",
    "Follow another public channel you are a member of: new messages there are forwarded to this conversation, and you act here (never post in the followed channel because of a follow). A follow set up from a thread ends after the thread is quiet for a week.",
    { channel: str("Channel to follow, e.g. #incidents."), instructions: str("What to look for and what to do when it appears.") },
    ["channel", "instructions"],
  ),
  tool("list_routines", "List the routines (schedules, webhook triggers, follows) of this room or another channel.", {
    channel: str("Optional room name; default is the current room."),
  }),
  tool(
    "update_routine",
    "Pause, resume, reschedule, rename or change the instructions of a routine.",
    {
      routine_id: str("Routine ID."),
      enabled: { type: "boolean", description: "false pauses, true resumes." },
      schedule_cron: str("New cron expression."),
      timezone: str("New IANA timezone."),
      title: str("New title."),
      prompt: str("New instructions."),
    },
    ["routine_id"],
  ),
  tool("delete_routine", "Delete a routine permanently.", { routine_id: str("Routine ID.") }, ["routine_id"]),
  tool("list_past_sessions", "List earlier Claude sessions (threads and the channel session) in this room, newest first.", {
    limit: int("Max entries (default 10)."),
  }),
  tool("read_session_transcript", "Read the messages exchanged in an earlier session of this room (from list_past_sessions).", {
    session_id: str("Session ID from list_past_sessions."),
  }, ["session_id"]),
  tool("describe_access", "Describe what this conversation can reach: connectors, repositories, web access, memory, routines, participation mode, spend limits. Use it to answer 'what can you access here?'.", {}),
  tool(
    "set_channel_participation",
    "Change how you participate in this channel: mention_only (reply only when @-mentioned), auto (may reply to untagged messages when clearly useful), always_awake (auto, and never stop reading), thread_per_message (start a working session for every top-level message). Applies to the whole channel.",
    { mode: { type: "string", enum: ["mention_only", "auto", "always_awake", "thread_per_message"] } },
    ["mode"],
  ),
];

const WORKER_ONLY: CustomToolDef[] = [
  tool(
    "update_checklist",
    "Show or update the live checklist for the current task in the thread. Send the full list each time; it replaces the previous one in place. Use it for tasks with three or more steps.",
    {
      title: str("Optional heading."),
      items: {
        type: "array",
        items: {
          type: "object",
          properties: {
            text: { type: "string" },
            status: { type: "string", enum: ["pending", "in_progress", "done", "skipped", "failed"] },
          },
          required: ["text", "status"],
          additionalProperties: false,
        },
      },
    },
    ["items"],
  ),
  tool("set_task_title", "Set a 2-6 word description of the current task; it is shown next to your name on replies in this thread.", {
    title: str("e.g. 'debugging the checkout latency'"),
  }, ["title"]),
];

const ROUTER_ONLY: CustomToolDef[] = [
  tool(
    "reply_in_thread",
    "Post a reply in the thread under a top-level channel message. Use for answers that fit in one message.",
    { message_id: str("ID of the top-level message to answer."), text: str("Reply text (Rocket.Chat markdown).") },
    ["message_id", "text"],
  ),
  tool(
    "start_working_session",
    "Start a dedicated working session in the thread under a message, for tasks that need investigation, tools, code, files, or a longer exchange. The working session gets its own sandbox and runs independently; people steer it by replying in that thread.",
    {
      message_id: str("ID of the top-level message the work belongs to."),
      title: str("2-6 word task description, shown next to Claude's name, e.g. 'investigating checkout latency'."),
      task: str("Complete brief for the working session: the goal, relevant context you already know, and what done looks like."),
    },
    ["message_id", "title", "task"],
  ),
  tool(
    "handoff_to_thread",
    "Pass new information to a working session already running in a thread (listed under 'Active working threads') instead of replying yourself.",
    { thread_id: str("Root message ID of the working thread."), note: str("What to pass on, with who said it.") },
    ["thread_id", "note"],
  ),
];

export function customTools(profile: "router" | "worker"): CustomToolDef[] {
  return profile === "router" ? [...ROUTER_ONLY, ...SHARED] : [...WORKER_ONLY, ...SHARED];
}

export const ALL_CUSTOM_TOOL_NAMES = new Set([...SHARED, ...WORKER_ONLY, ...ROUTER_ONLY].map((t) => t.name));
