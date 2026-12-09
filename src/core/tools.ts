import type { ApprovalRecord, RoutineRecord } from "../store/db.js";
import { shortId } from "../store/db.js";
import type { RcMessage } from "../rocketchat/types.js";
import type { Core } from "./context.js";
import type { RoomInfo } from "./chat.js";
import { approvalButtons, type SessionPump, type ToolResult } from "./pump.js";
import { crossPostRule } from "./access.js";
import { attributionLine, formatUsd, hhmm, transcriptLine, truncate, type ChecklistItem } from "./format.js";
import { downloadFiles } from "./inbound.js";
import { PARTICIPATION_MODES, type Participation } from "../config.js";
import { log } from "../log.js";

type Input = Record<string, unknown>;

const ok = (text: string): ToolResult => ({ text });
const fail = (text: string): ToolResult => ({ text, isError: true });

function str(input: Input, key: string): string | undefined {
  const v = input[key];
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function num(input: Input, key: string, def: number, min: number, max: number): number {
  const v = Number(input[key]);
  return Number.isFinite(v) ? Math.max(min, Math.min(max, Math.round(v))) : def;
}

export function describeRoutine(r: RoutineRecord, publicUrl?: string): string {
  const state = r.enabled ? "" : " (paused)";
  if (r.kind === "schedule") {
    const next = r.nextRunAt ? `, next run ${hhmm(new Date(r.nextRunAt))}` : "";
    return `- \`${r.id}\` *${r.title}*${state}: cron \`${r.cron}\` (${r.timezone})${next}; reports in ${r.reportIn === "thread" ? "its thread" : "a new post each run"}; by @${r.createdBy}`;
  }
  if (r.kind === "webhook") {
    const url = publicUrl ? `${publicUrl.replace(/\/+$/, "")}/hooks/routines/${r.id}` : `/hooks/routines/${r.id}`;
    return `- \`${r.id}\` *${r.title}*${state}: webhook trigger at ${url}; by @${r.createdBy}`;
  }
  return `- \`${r.id}\` *${r.title}*${state}: follows <#${r.watchRoomId}>; by @${r.createdBy}`;
}

/** Executes the bridge-side custom tools; enforces where Claude may read and post. */
export class ToolExecutor {
  private core!: Core;

  attach(core: Core): void {
    this.core = core;
  }

  async execute(pump: SessionPump, name: string, input: Input, toolUseId: string): Promise<ToolResult | "deferred"> {
    const origin = await pump.room();
    log.debug("tool", { session: pump.id, name });
    switch (name) {
      case "read_channel_history":
        return this.readHistory(origin, input);
      case "read_thread":
        return this.readThread(origin, input);
      case "search_messages":
        return this.search(origin, input);
      case "list_channels":
        return this.listChannels();
      case "lookup_user":
        return this.lookupUser(input);
      case "post_message":
        return this.postMessage(pump, origin, input, toolUseId);
      case "add_reaction":
        return this.addReaction(origin, input);
      case "create_routine":
        return this.createRoutine(pump, origin, input);
      case "create_webhook_trigger":
        return this.createWebhook(pump, origin, input);
      case "follow_channel":
        return this.followChannel(pump, origin, input);
      case "list_routines":
        return this.listRoutines(origin, input);
      case "update_routine":
        return this.updateRoutine(pump, origin, input);
      case "delete_routine":
        return this.deleteRoutine(pump, origin, input);
      case "list_past_sessions":
        return this.listSessions(origin, input);
      case "read_session_transcript":
        return this.readTranscript(origin, input);
      case "describe_access":
        return ok(await this.describeAccess(origin, pump));
      case "set_channel_participation":
        return this.setParticipation(pump, origin, input);
      case "update_checklist":
        return this.updateChecklist(pump, input);
      case "set_task_title": {
        const title = str(input, "title");
        if (!title) return fail("title is required");
        pump.setTaskTitle(title);
        return ok("Title set.");
      }
      case "reply_in_thread":
        return this.replyInThread(pump, origin, input);
      case "start_working_session":
        return this.startWorkingSession(pump, origin, input);
      case "handoff_to_thread":
        return this.handoff(pump, origin, input);
      default:
        return fail(`Unknown tool ${name}`);
    }
  }

  // ------------------------------------------------------------------ reading

  /** Rooms other than the current one are readable only when public and joined. */
  private async readableRoom(origin: RoomInfo, ref: string | undefined): Promise<RoomInfo | string> {
    if (!ref) return origin;
    const room = await this.core.chat.roomByRef(ref);
    if (!room) return `No room named ${ref} found.`;
    if (room.id === origin.id) return room;
    if (room.type !== "c") return `${room.label} is not a public channel; it can only be read from inside it.`;
    if (!this.core.chat.isMember(room.id)) return `I'm not a member of ${room.label}. Someone can add me there with /invite @${this.core.chat.botUsername}.`;
    return room;
  }

  private async readHistory(origin: RoomInfo, input: Input): Promise<ToolResult> {
    const room = await this.readableRoom(origin, str(input, "channel"));
    if (typeof room === "string") return fail(room);
    const msgs = await this.core.chat.rest.history(
      { _id: room.id, t: room.type },
      { count: num(input, "limit", 30, 1, 100), oldest: str(input, "after"), latest: str(input, "before") },
    );
    const lines = msgs
      .filter((m) => !m.t)
      .sort((a, b) => Date.parse(String(a.ts)) - Date.parse(String(b.ts)))
      .map((m) => {
        const where = m.tmid ? ` (reply in thread ${m.tmid})` : m.tcount ? ` (thread with ${m.tcount} replies)` : "";
        return transcriptLine(m, this.core.chat.botUserId) + where;
      });
    return ok(lines.length ? `${room.label}, oldest first:\n${lines.join("\n")}` : `No messages in ${room.label} for that range.`);
  }

  private async readThread(origin: RoomInfo, input: Input): Promise<ToolResult> {
    const id = str(input, "thread_id");
    if (!id) return fail("thread_id is required");
    const root = await this.core.chat.rest.getMessage(id);
    if (!root) return fail(`Message ${id} not found.`);
    const room = await this.readableRoom(origin, root.rid === origin.id ? undefined : root.rid);
    if (typeof room === "string") return fail(room);
    const rootId = root.tmid ?? root._id;
    const head = root.tmid ? await this.core.chat.rest.getMessage(rootId) : root;
    const replies = await this.core.chat.rest.threadMessages(rootId, num(input, "limit", 50, 1, 200));
    const lines = [head, ...replies].filter((m): m is RcMessage => !!m).map((m) => transcriptLine(m, this.core.chat.botUserId));
    return ok(`Thread ${rootId} in ${room.label}:\n${lines.join("\n")}`);
  }

  private async search(origin: RoomInfo, input: Input): Promise<ToolResult> {
    const query = str(input, "query");
    if (!query) return fail("query is required");
    const limit = num(input, "limit", 20, 1, 50);
    const ref = str(input, "channel");
    const rooms: RoomInfo[] = [];
    if (ref) {
      const r = await this.readableRoom(origin, ref);
      if (typeof r === "string") return fail(r);
      rooms.push(r);
    } else {
      rooms.push(origin);
      for (const rid of this.core.chat.memberRooms) {
        if (rid === origin.id || rooms.length >= 25) continue;
        const r = await this.core.chat.room(rid);
        if (r?.type === "c") rooms.push(r);
      }
    }
    const hits: string[] = [];
    for (const r of rooms) {
      if (hits.length >= limit) break;
      const found = await this.core.chat.rest.search(r.id, query, limit).catch(() => [] as RcMessage[]);
      for (const m of found) {
        if (hits.length >= limit) break;
        hits.push(`${r.label} ${transcriptLine(m, this.core.chat.botUserId)}${m.tmid ? ` (in thread ${m.tmid})` : ""}`);
      }
    }
    return ok(hits.length ? hits.join("\n") : `No matches for "${query}".`);
  }

  private async listChannels(): Promise<ToolResult> {
    const rooms = await this.core.chat.rest.joinedPublicChannels();
    if (!rooms.length) return ok("I'm not a member of any public channels.");
    return ok(rooms.map((r) => `- #${r.name} (${r.usersCount ?? "?"} members, id ${r._id})`).join("\n"));
  }

  private async lookupUser(input: Input): Promise<ToolResult> {
    const username = str(input, "username")?.replace(/^@/, "");
    if (!username) return fail("username is required");
    const u = await this.core.chat.rest.userInfo({ username });
    if (!u) return fail(`No user @${username}.`);
    const tz = u.utcOffset != null ? `UTC${u.utcOffset >= 0 ? "+" : ""}${u.utcOffset}` : "unknown";
    return ok(`@${u.username}: ${u.name ?? ""}; roles: ${(u.roles ?? []).join(", ") || "none"}; ${u.active === false ? "deactivated" : "active"}; timezone offset ${tz}`);
  }

  // ------------------------------------------------------------------ posting

  private async postMessage(pump: SessionPump, origin: RoomInfo, input: Input, toolUseId: string): Promise<ToolResult | "deferred"> {
    const { chat, store, sessions } = this.core;
    const ref = str(input, "channel");
    const text = str(input, "text");
    if (!ref || !text) return fail("channel and text are required");
    const target = await chat.roomByRef(ref);
    if (!target) return fail(`No room named ${ref}.`);
    if (target.id === origin.id) return fail("That is the current room; just reply normally instead of using post_message.");
    const rule = crossPostRule(origin, target, sessions.settingsFor(origin), chat.isMember(target.id));
    if (!rule.ok) return fail(rule.reason);
    const threadId = str(input, "thread_id") ?? null;
    if (!rule.needsApproval) return this.doCrosspost(pump.rec.id, origin, target, text, threadId, pump.rec.createdBy, pump.rec.threadId);

    const id = shortId(6);
    const summary = `:outbox_tray: Claude wants to post in ${target.label}${threadId ? ` (thread ${threadId})` : ""}:\n${text
      .split("\n")
      .map((l) => `> ${l}`)
      .join("\n")}`;
    store.insertApproval({
      id,
      kind: "crosspost",
      sessionId: pump.rec.id,
      eventId: toolUseId,
      roomId: origin.id,
      threadId: pump.rec.threadId,
      requestedBy: origin.usernames[0] ?? pump.rec.createdBy,
      summary: truncate(summary, 4000),
      payload: JSON.stringify({ targetId: target.id, text, threadId }),
      status: "pending",
      createdAt: Date.now(),
      messageId: null,
    });
    const msg = await chat.post(origin.id, `${truncate(summary, 4000)}\nApprove with \`!approve ${id}\` or deny with \`!deny ${id}\`.`, {
      tmid: pump.rec.threadId ?? undefined,
      attachments: approvalButtons(chat.botUsername, id),
    });
    store.setApprovalStatus(id, "pending", msg._id);
    return "deferred";
  }

  async finishCrosspost(a: ApprovalRecord, decision: "approved" | "denied" | "expired", by?: string): Promise<ToolResult> {
    if (decision !== "approved") return fail(decision === "expired" ? "Nobody approved the post in time; it was not sent." : `@${by} declined; the post was not sent.`);
    const p = JSON.parse(a.payload ?? "{}") as { targetId: string; text: string; threadId: string | null };
    const origin = await this.core.chat.room(a.roomId);
    const target = await this.core.chat.room(p.targetId);
    if (!origin || !target) return fail("The room is no longer available.");
    return this.doCrosspost(a.sessionId, origin, target, p.text, p.threadId, a.requestedBy, a.threadId, by);
  }

  private async doCrosspost(
    sessionId: string,
    origin: RoomInfo,
    target: RoomInfo,
    text: string,
    threadId: string | null,
    requester: string | null,
    originThread: string | null,
    approvedBy?: string,
  ): Promise<ToolResult> {
    const { chat, store } = this.core;
    const originLink = origin.type === "c" && originThread ? await chat.permalink(origin.id, originThread) : undefined;
    const attribution = attributionLine({ originLabel: origin.type === "d" ? "a direct message" : origin.label, originLink, requester, approvedBy });
    const msg = await chat.post(target.id, `${text}\n${attribution}`, { tmid: threadId ?? undefined });
    store.recordPosted({ msgId: msg._id, sessionId, roomId: target.id, threadId: threadId ?? null, kind: "crosspost" });
    store.audit({ roomId: origin.id, threadId: originThread, sessionId, actor: approvedBy ?? requester, action: "crosspost", detail: { target: target.label, msgId: msg._id } });
    const link = await chat.permalink(target.id, msg._id);
    return ok(`Posted in ${target.label}: ${link}. Replies to that message will be forwarded to you here.`);
  }

  private async addReaction(origin: RoomInfo, input: Input): Promise<ToolResult> {
    const id = str(input, "message_id");
    let emoji = str(input, "emoji");
    if (!id || !emoji) return fail("message_id and emoji are required");
    const m = await this.core.chat.rest.getMessage(id);
    if (!m) return fail(`Message ${id} not found.`);
    const room = await this.readableRoom(origin, m.rid === origin.id ? undefined : m.rid);
    if (typeof room === "string") return fail(room);
    if (!emoji.startsWith(":")) emoji = `:${emoji.replace(/:/g, "")}:`;
    await this.core.chat.rest.react(id, emoji, true);
    return ok("Reacted.");
  }

  // ------------------------------------------------------------------ routines

  private async createRoutine(pump: SessionPump, origin: RoomInfo, input: Input): Promise<ToolResult> {
    const title = str(input, "title");
    const cron = str(input, "schedule_cron");
    const timezone = str(input, "timezone");
    const prompt = str(input, "prompt");
    if (!title || !cron || !timezone || !prompt) return fail("title, schedule_cron, timezone and prompt are required");
    const reportIn = str(input, "report_in") === "thread" && pump.rec.threadId ? "thread" : "channel";
    try {
      const r = this.core.routines.create({
        kind: "schedule",
        roomId: origin.id,
        threadId: reportIn === "thread" ? pump.rec.threadId : null,
        title,
        prompt,
        cron,
        timezone,
        createdBy: pump.lastAuthor ?? pump.rec.createdBy ?? "unknown",
        reportIn,
      });
      return ok(`Created routine ${r.id}:\n${describeRoutine(r)}`);
    } catch (err) {
      return fail(String((err as Error).message ?? err));
    }
  }

  private async createWebhook(pump: SessionPump, origin: RoomInfo, input: Input): Promise<ToolResult> {
    const title = str(input, "title");
    const prompt = str(input, "prompt");
    if (!title || !prompt) return fail("title and prompt are required");
    const publicUrl = this.core.config.http.publicUrl;
    if (!publicUrl) return fail("Webhook triggers are not enabled on this server: an admin needs to set http.publicUrl and expose /hooks/* to the sender.");
    const r = this.core.routines.create({
      kind: "webhook",
      roomId: origin.id,
      threadId: null,
      title,
      prompt,
      createdBy: pump.lastAuthor ?? pump.rec.createdBy ?? "unknown",
      reportIn: "channel",
    });
    const url = `${publicUrl.replace(/\/+$/, "")}/hooks/routines/${r.id}`;
    return ok(
      `Created webhook trigger ${r.id}. Configure the sender with:\n- URL: ${url}\n- Method: POST (JSON or text body)\n- Header: X-Routine-Secret: ${r.secret}\nTell the person to copy the secret now; treat it like a password. Don't repeat it elsewhere.`,
    );
  }

  private async followChannel(pump: SessionPump, origin: RoomInfo, input: Input): Promise<ToolResult> {
    const ref = str(input, "channel");
    const instructions = str(input, "instructions");
    if (!ref || !instructions) return fail("channel and instructions are required");
    const target = await this.core.chat.roomByRef(ref);
    if (!target) return fail(`No room named ${ref}.`);
    if (target.id === origin.id) return fail("That is the current room.");
    if (target.type !== "c") return fail(`${target.label} is not a public channel; I can only follow public channels.`);
    if (!this.core.chat.isMember(target.id)) return fail(`I'm not a member of ${target.label}; someone needs to add me there first.`);
    let threadId = pump.rec.threadId;
    let reportIn: "thread" | "channel" = "thread";
    if (!threadId) {
      // Channel-level follow: anchor a thread for the forwarded updates.
      const anchor = await this.core.chat.post(origin.id, `:satellite: Following ${target.label}: ${truncate(instructions, 300)}`);
      threadId = anchor._id;
      reportIn = "channel";
      this.core.store.recordPosted({ msgId: anchor._id, sessionId: pump.rec.id, roomId: origin.id, threadId: anchor._id, kind: "notice" });
    }
    const r = this.core.routines.create({
      kind: "follow",
      roomId: origin.id,
      threadId,
      title: `Follow ${target.label}`,
      prompt: instructions,
      watchRoomId: target.id,
      createdBy: pump.lastAuthor ?? pump.rec.createdBy ?? "unknown",
      reportIn,
    });
    const expiry = reportIn === "thread" ? ` It ends after this thread is quiet for ${this.core.config.routines.followExpiryDays} days.` : "";
    return ok(`Following ${target.label} (routine ${r.id}). New messages there are forwarded to thread ${threadId}.${expiry}`);
  }

  private async listRoutines(origin: RoomInfo, input: Input): Promise<ToolResult> {
    const room = await this.readableRoom(origin, str(input, "channel"));
    if (typeof room === "string") return fail(room);
    const list = this.core.store.routinesInRoom(room.id);
    if (!list.length) return ok(`No routines in ${room.label}.`);
    return ok(`Routines in ${room.label}:\n${list.map((r) => describeRoutine(r, this.core.config.http.publicUrl)).join("\n")}`);
  }

  private ownRoutine(origin: RoomInfo, id: string | undefined): RoutineRecord | string {
    if (!id) return "routine_id is required";
    const r = this.core.store.routine(id);
    if (!r) return `No routine ${id}.`;
    if (r.roomId !== origin.id) return "That routine belongs to another room; change it from there.";
    return r;
  }

  private async updateRoutine(pump: SessionPump, origin: RoomInfo, input: Input): Promise<ToolResult> {
    const r = this.ownRoutine(origin, str(input, "routine_id"));
    if (typeof r === "string") return fail(r);
    try {
      const updated = this.core.routines.update(r.id, {
        enabled: typeof input.enabled === "boolean" ? input.enabled : undefined,
        cron: str(input, "schedule_cron"),
        timezone: str(input, "timezone"),
        title: str(input, "title"),
        prompt: str(input, "prompt"),
      });
      this.core.store.audit({ roomId: origin.id, sessionId: pump.id, actor: pump.lastAuthor, action: "routine.update", detail: { id: r.id } });
      return ok(`Updated:\n${describeRoutine(updated, this.core.config.http.publicUrl)}`);
    } catch (err) {
      return fail(String((err as Error).message ?? err));
    }
  }

  private async deleteRoutine(pump: SessionPump, origin: RoomInfo, input: Input): Promise<ToolResult> {
    const r = this.ownRoutine(origin, str(input, "routine_id"));
    if (typeof r === "string") return fail(r);
    this.core.routines.remove(r.id);
    this.core.store.audit({ roomId: origin.id, sessionId: pump.id, actor: pump.lastAuthor, action: "routine.delete", detail: { id: r.id, title: r.title } });
    return ok(`Deleted routine ${r.id} (${r.title}).`);
  }

  // ------------------------------------------------------------------ sessions and access

  private async listSessions(origin: RoomInfo, input: Input): Promise<ToolResult> {
    const list = this.core.store.sessionsInRoom(origin.id, num(input, "limit", 10, 1, 50));
    if (!list.length) return ok("No earlier sessions in this room.");
    return ok(
      list
        .map(
          (s) =>
            `- ${s.id}: ${s.kind}${s.threadId ? ` in thread ${s.threadId}` : ""}${s.title ? `, "${s.title}"` : ""}, started ${hhmm(new Date(s.createdAt))}${s.createdBy ? ` by @${s.createdBy}` : ""}, ${s.status}`,
        )
        .join("\n"),
    );
  }

  private async readTranscript(origin: RoomInfo, input: Input): Promise<ToolResult> {
    const id = str(input, "session_id");
    const s = id ? this.core.store.session(id) : undefined;
    if (!s || s.roomId !== origin.id) return fail("No session with that ID in this room.");
    const { chat } = this.core;
    let msgs: RcMessage[];
    if (s.threadId) {
      const root = await chat.rest.getMessage(s.threadId);
      msgs = [...(root ? [root] : []), ...(await chat.rest.threadMessages(s.threadId, 200))];
    } else {
      msgs = await chat.rest.history(
        { _id: origin.id, t: origin.type },
        { count: 100, oldest: new Date(s.createdAt).toISOString(), latest: new Date(s.lastActivityAt + 60_000).toISOString() },
      );
      msgs.sort((a, b) => Date.parse(String(a.ts)) - Date.parse(String(b.ts)));
    }
    return ok(msgs.filter((m) => !m.t).map((m) => transcriptLine(m, chat.botUserId)).join("\n") || "No messages found.");
  }

  async describeAccess(room: RoomInfo, pump?: SessionPump): Promise<string> {
    const { config, store, sessions } = this.core;
    const s = sessions.settingsFor(room);
    const lines: string[] = [`*What Claude can reach from ${room.label}*`];
    if (room.type !== "d") lines.push(`- Participation: ${store.channel(room.id).participation ?? s.participation}`);
    lines.push(`- Model: ${s.model}${s.allowFastMode ? " (fast mode available)" : ""}`);
    lines.push(
      `- Connectors: ${s.mcpServers.length ? s.mcpServers.map((m) => `${m.name}${m.permission === "always_ask" ? " (asks before each call)" : ""}`).join(", ") : "none"}`,
    );
    const repos = s.repositories.map((r) => `${r.url}${process.env[r.tokenEnv] ? "" : " (token missing)"}`);
    lines.push(`- Repositories: ${repos.length ? repos.join(", ") : "none"}`);
    lines.push(`- Web: ${[s.webSearch && "search", s.webFetch && "fetch"].filter(Boolean).join(" and ") || "off"}${s.webAllowedDomains.length ? ` (only ${s.webAllowedDomains.join(", ")})` : ""}`);
    const mem =
      room.type === "d"
        ? "notes for this conversation only"
        : room.type === "c"
          ? "this channel's notes (read-write) and workspace notes (read-write)"
          : "this channel's notes (read-write) and workspace notes (read-only)";
    lines.push(`- Memory: ${mem}`);
    const cross =
      !s.allowCrossChannelPosting || room.type === "p" || room.isGroupDm
        ? "no"
        : room.type === "d"
          ? "public channels Claude is in, each post approved by you"
          : "public channels Claude is in, with an attribution line";
    lines.push(`- Posting into other channels: ${cross}`);
    const routines = store.routinesInRoom(room.id);
    lines.push(`- Routines here: ${routines.length}`);
    const month = store.monthSpendCents(room.id);
    lines.push(
      `- Spend this month here: ${formatUsd(month)}${s.monthlySpendLimitUsd ? ` of ${formatUsd(s.monthlySpendLimitUsd * 100)}` : ""}${config.spend.monthlyLimitUsd ? ` (server limit ${formatUsd(config.spend.monthlyLimitUsd * 100)})` : ""}`,
    );
    if (s.sessionBudgetUsd) lines.push(`- Budget per session: ${formatUsd(s.sessionBudgetUsd * 100)}`);
    if (pump?.rec.profile === "worker") lines.push(`- This session: ${pump.rec.model}${pump.rec.fast ? " (fast)" : ""}`);
    return lines.join("\n");
  }

  private async setParticipation(pump: SessionPump, origin: RoomInfo, input: Input): Promise<ToolResult> {
    const mode = str(input, "mode") as Participation | undefined;
    if (!mode || !PARTICIPATION_MODES.includes(mode)) return fail(`mode must be one of ${PARTICIPATION_MODES.join(", ")}`);
    const result = this.applyParticipation(origin, mode, pump.lastAuthor ?? pump.rec.createdBy);
    return result.ok ? ok(result.message) : fail(result.message);
  }

  applyParticipation(room: RoomInfo, mode: Participation | null, actor: string | null): { ok: boolean; message: string } {
    if (room.type === "d") return { ok: false, message: "Participation modes apply to channels, not direct messages." };
    const s = this.core.sessions.settingsFor(room);
    if (s.memberEdits === "block") return { ok: false, message: "An admin has locked this channel's settings; ask them to change participation." };
    this.core.store.updateChannel(room.id, { participation: mode, messagesSincePost: 0 });
    this.core.store.audit({ roomId: room.id, actor, action: "participation.set", detail: { mode } });
    return { ok: true, message: `Participation in ${room.label} is now ${mode ?? `the configured default (${s.participation})`}.` };
  }

  // ------------------------------------------------------------------ worker-only

  private async updateChecklist(pump: SessionPump, input: Input): Promise<ToolResult> {
    const raw = Array.isArray(input.items) ? input.items : [];
    const items: ChecklistItem[] = raw
      .filter((i): i is { text: string; status: string } => !!i && typeof (i as any).text === "string")
      .map((i) => ({
        text: truncate(i.text, 200),
        status: (["pending", "in_progress", "done", "skipped", "failed"].includes(i.status) ? i.status : "pending") as ChecklistItem["status"],
      }))
      .slice(0, 30);
    if (!items.length) return fail("items must be a non-empty list");
    await pump.updateChecklist(str(input, "title"), items);
    return ok("Checklist updated.");
  }

  // ------------------------------------------------------------------ router-only

  private async rootOf(origin: RoomInfo, messageId: string | undefined): Promise<RcMessage | string> {
    if (!messageId) return "message_id is required";
    const m = await this.core.chat.rest.getMessage(messageId);
    if (!m || m.rid !== origin.id) return `Message ${messageId} is not in ${origin.label}.`;
    return m;
  }

  private async replyInThread(pump: SessionPump, origin: RoomInfo, input: Input): Promise<ToolResult> {
    const text = str(input, "text");
    const m = await this.rootOf(origin, str(input, "message_id"));
    if (typeof m === "string") return fail(m);
    if (!text) return fail("text is required");
    const tmid = m.tmid ?? m._id;
    await pump.postReply(text, { tmid });
    pump.markMentionHandled(m._id);
    this.core.store.updateChannel(origin.id, { messagesSincePost: 0, lastPostAt: Date.now() });
    return ok("Replied.");
  }

  private async startWorkingSession(pump: SessionPump, origin: RoomInfo, input: Input): Promise<ToolResult> {
    const { sessions, store, chat, config } = this.core;
    const m = await this.rootOf(origin, str(input, "message_id"));
    if (typeof m === "string") return fail(m);
    const task = str(input, "task");
    if (!task) return fail("task is required");
    const tmid = m.tmid ?? m._id;
    const existing = sessions.active("thread", origin.id, tmid);
    if (existing) {
      await sessions.deliver(existing, { text: `[From the channel session] ${task}`, author: m.u.username });
      pump.markMentionHandled(m._id);
      return ok(`A working session is already running in thread ${tmid}; passed the brief to it.`);
    }
    const title = str(input, "title")?.slice(0, 60) ?? null;
    const session = await sessions.start({ kind: "thread", room: origin, threadId: tmid, createdBy: m.u.username, origin: "router", title });
    const context: string[] = [];
    if (m.tmid) {
      const replies = await chat.rest.threadMessages(tmid, config.sessions.threadContextMessages);
      context.push("Thread so far, oldest first:", ...replies.map((r) => transcriptLine(r, chat.botUserId)));
    }
    const text = [
      `Brief from the channel session: ${task}`,
      "",
      `Original message from @${m.u.username} (id ${m._id}):`,
      m.msg ?? "",
      ...(context.length ? ["", ...context] : []),
    ].join("\n");
    await sessions.deliver(session, { text, files: await downloadFiles(chat, m), author: m.u.username });
    pump.markMentionHandled(m._id);
    store.updateChannel(origin.id, { messagesSincePost: 0, lastPostAt: Date.now() });
    return ok(`Started a working session in thread ${tmid}.`);
  }

  private async handoff(pump: SessionPump, origin: RoomInfo, input: Input): Promise<ToolResult> {
    const threadId = str(input, "thread_id");
    const note = str(input, "note");
    if (!threadId || !note) return fail("thread_id and note are required");
    const s = this.core.sessions.active("thread", origin.id, threadId);
    if (!s) return fail(`No working session is active in thread ${threadId}.`);
    await this.core.sessions.deliver(s, { text: `[Passed on from the channel] ${note}`, author: pump.lastAuthor ?? undefined });
    for (const id of pump.pendingMentionIds()) pump.markMentionHandled(id);
    return ok("Passed on.");
  }
}
