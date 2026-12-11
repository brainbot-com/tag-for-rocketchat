import type { ChatMessage, RoomInfo } from "../ports";
import type { ApprovalRecord, RoutineRecord } from "../store";
import { stableId } from "../store";
import { PARTICIPATION_MODES, type Participation } from "../config/config";
import type { Core } from "./core";
import type { SessionPump, ToolResult } from "./pump";
import { crossPostRule } from "./access";
import { attributionLine, formatUsd, hhmm, transcriptLine, truncate, type ChecklistItem } from "./format";
import { downloadFiles } from "./inbound";
import { approvalBlocks } from "./ui";

type Input = Record<string, unknown>;

const ok = (text: string): ToolResult => ({ text });
const fail = (text: string): ToolResult => ({ text, isError: true });

function str(input: Input, key: string): string | undefined {
  const v = input[key];
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function num(input: Input, key: string, def: number, min: number, max: number): number {
  const v = Number(input[key]);
  return input[key] !== undefined && Number.isFinite(v) ? Math.max(min, Math.min(max, Math.round(v))) : def;
}

function errText(err: unknown): string {
  return String((err as Error) && (err as Error).message ? (err as Error).message : err);
}

const CHECKLIST_STATUSES = ["pending", "in_progress", "done", "skipped", "failed"];

export function describeRoutine(r: RoutineRecord, webhookBase: string): string {
  const state = r.enabled ? "" : " (paused)";
  if (r.kind === "schedule") {
    const next = r.nextRunAt && r.enabled ? `, next run ${hhmm(r.nextRunAt)}` : "";
    return `- \`${r.id}\` *${r.title}*${state}: cron \`${r.cron}\` (${r.timezone})${next}; reports in ${r.reportIn === "thread" ? "its thread" : "a new post each run"}; by @${r.createdBy}`;
  }
  if (r.kind === "webhook") return `- \`${r.id}\` *${r.title}*${state}: webhook trigger at ${webhookBase}/${r.id}; by @${r.createdBy}`;
  return `- \`${r.id}\` *${r.title}*${state}: follows <#${r.watchRoomId}>; by @${r.createdBy}`;
}

/** Executes the app-side custom tools and enforces where Claude may read and post. */
export class ToolExecutor {
  constructor(private readonly core: Core) {}

  async execute(pump: SessionPump, name: string, input: Input, toolUseId: string): Promise<ToolResult | "deferred"> {
    const origin = await pump.room();
    this.core.log.debug("tool", pump.id, name);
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
        await pump.setTaskTitle(title);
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

  private actor(pump: SessionPump): string {
    return pump.state.lastAuthor || pump.rec.createdBy || "unknown";
  }

  // ------------------------------------------------------------------ reading

  /** Rooms other than the current one are readable only when public and joined. */
  private async readableRoom(origin: RoomInfo, ref: string | undefined): Promise<RoomInfo | string> {
    if (!ref) return origin;
    const { chat } = this.core;
    const room = await chat.roomByRef(ref);
    if (!room) return `No room named ${ref} found.`;
    if (room.id === origin.id) return room;
    if (room.type !== "c") return `${room.label} is not a public channel; it can only be read from inside it.`;
    if (!(await chat.isMember(room.id))) return `I'm not a member of ${room.label}. Someone can add me there with /invite @${chat.bot.username}.`;
    return room;
  }

  private line(m: ChatMessage): string {
    return transcriptLine(m, this.core.chat.bot.id);
  }

  private async readHistory(origin: RoomInfo, input: Input): Promise<ToolResult> {
    const room = await this.readableRoom(origin, str(input, "channel"));
    if (typeof room === "string") return fail(room);
    const before = str(input, "before");
    const after = str(input, "after");
    const msgs = await this.core.chat.history(room.id, {
      limit: num(input, "limit", 30, 1, 100),
      before: before && !isNaN(Date.parse(before)) ? new Date(before) : undefined,
      after: after && !isNaN(Date.parse(after)) ? new Date(after) : undefined,
    });
    const lines = msgs
      .filter((m) => !m.type)
      .map((m) => {
        const where = m.threadCount ? ` (thread with ${m.threadCount} replies)` : "";
        return this.line(m) + where;
      });
    return ok(lines.length ? `${room.label}, oldest first:\n${lines.join("\n")}` : `No messages in ${room.label} for that range.`);
  }

  private async readThread(origin: RoomInfo, input: Input): Promise<ToolResult> {
    const id = str(input, "thread_id");
    if (!id) return fail("thread_id is required");
    const { chat } = this.core;
    const first = await chat.getMessage(id);
    if (!first) return fail(`Message ${id} not found.`);
    const room = await this.readableRoom(origin, first.roomId === origin.id ? undefined : first.roomId);
    if (typeof room === "string") return fail(room);
    const rootId = first.threadId || first.id;
    const head = first.threadId ? await chat.getMessage(rootId) : first;
    const replies = await chat.threadReplies(rootId, num(input, "limit", 50, 1, 200));
    const lines = (head ? [head] : []).concat(replies).map((m) => this.line(m));
    return ok(`Thread ${rootId} in ${room.label}:\n${lines.join("\n")}`);
  }

  /** Rocket.Chat's Apps-Engine has no search API: scan recent messages of the rooms instead. */
  private async search(origin: RoomInfo, input: Input): Promise<ToolResult> {
    const query = str(input, "query");
    if (!query) return fail("query is required");
    const { chat } = this.core;
    const limit = num(input, "limit", 20, 1, 50);
    const ref = str(input, "channel");
    const rooms: RoomInfo[] = [];
    if (ref) {
      const r = await this.readableRoom(origin, ref);
      if (typeof r === "string") return fail(r);
      rooms.push(r);
    } else {
      rooms.push(origin);
      for (const rid of await chat.memberRoomIds()) {
        if (rid === origin.id || rooms.length >= 15) continue;
        const r = await chat.room(rid);
        if (r && r.type === "c") rooms.push(r);
      }
    }
    const words = query
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length > 0);
    const hits: string[] = [];
    for (const r of rooms) {
      if (hits.length >= limit) break;
      const msgs = await chat.history(r.id, { limit: rooms.length === 1 ? 1000 : 300, includeThreads: true }).catch(() => [] as ChatMessage[]);
      for (let i = msgs.length - 1; i >= 0 && hits.length < limit; i--) {
        const m = msgs[i];
        if (m.type) continue;
        const hay = `${m.text}\n${m.attachmentText || ""}\n${m.files.map((f) => f.name).join(" ")}`.toLowerCase();
        if (words.every((w) => hay.indexOf(w) >= 0)) hits.push(`${r.label} ${this.line(m)}${m.threadId ? ` (in thread ${m.threadId})` : ""}`);
      }
    }
    const scope = rooms.length === 1 ? `the recent history of ${rooms[0].label}` : `the recent history of ${rooms.length} rooms`;
    return ok(hits.length ? `Matches in ${scope}, newest first:\n${hits.join("\n")}` : `No matches for "${query}" in ${scope}.`);
  }

  private async listChannels(): Promise<ToolResult> {
    const { chat } = this.core;
    const lines: string[] = [];
    for (const rid of await chat.memberRoomIds()) {
      const r = await chat.room(rid);
      if (r && r.type === "c") lines.push(`- ${r.label} (id ${r.id})`);
    }
    return ok(lines.length ? lines.join("\n") : "I'm not a member of any public channels.");
  }

  private async lookupUser(input: Input): Promise<ToolResult> {
    const raw = str(input, "username");
    const username = raw ? raw.replace(/^@/, "") : undefined;
    if (!username) return fail("username is required");
    const u = await this.core.chat.user({ username });
    if (!u) return fail(`No user @${username}.`);
    const tz = u.utcOffset != null ? `UTC${u.utcOffset >= 0 ? "+" : ""}${u.utcOffset}` : "unknown";
    return ok(`@${u.username}: ${u.name || ""}; roles: ${u.roles.join(", ") || "none"}; ${u.active === false ? "deactivated" : "active"}; timezone offset ${tz}`);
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
    const rule = crossPostRule(origin, target, sessions.settingsFor(origin), await chat.isMember(target.id), chat.bot.username);
    if (!rule.ok) return fail(rule.reason);
    const threadId = str(input, "thread_id") || null;
    if (!rule.needsApproval) return this.doCrosspost(pump.rec.id, origin, target, text, threadId, pump.rec.createdBy, pump.rec.threadId);

    const id = stableId(pump.rec.id, toolUseId);
    if (await store.approval(id)) return "deferred";
    const summary = truncate(
      `:outbox_tray: Claude wants to post in ${target.label}${threadId ? ` (thread ${threadId})` : ""}:\n${text
        .split("\n")
        .map((l) => `> ${l}`)
        .join("\n")}`,
      4000,
    );
    await store.insertApproval({
      id,
      kind: "crosspost",
      sessionId: pump.rec.id,
      eventId: toolUseId,
      roomId: origin.id,
      threadId: pump.rec.threadId,
      requestedBy: origin.usernames[0] || pump.rec.createdBy,
      summary,
      payload: JSON.stringify({ targetId: target.id, text, threadId }),
      status: "pending",
      createdAt: Date.now(),
      messageId: null,
    });
    const msgId = await chat.post(origin.id, `${summary}\nApprove or deny below (or \`/claude approve ${id}\`).`, {
      threadId: pump.rec.threadId,
      blocks: approvalBlocks(id),
    });
    await store.setApproval(id, { messageId: msgId });
    await store.recordPosted({ msgId, sessionId: pump.rec.id, roomId: origin.id, threadId: pump.rec.threadId, kind: "approval" });
    return "deferred";
  }

  async finishCrosspost(a: ApprovalRecord, decision: "approved" | "denied" | "expired", by?: string): Promise<ToolResult> {
    if (decision !== "approved") return fail(decision === "expired" ? "Nobody approved the post in time; it was not sent." : `@${by} declined; the post was not sent.`);
    const p = JSON.parse(a.payload || "{}") as { targetId: string; text: string; threadId: string | null };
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
    const msgId = await chat.post(target.id, `${text}\n${attribution}`, { threadId });
    await store.recordPosted({ msgId, sessionId, roomId: target.id, threadId, kind: "crosspost" });
    await store.audit({ roomId: origin.id, threadId: originThread, sessionId, actor: approvedBy || requester, action: "crosspost", detail: { target: target.label, msgId } });
    const link = await chat.permalink(target.id, msgId);
    return ok(`Posted in ${target.label}: ${link}. Replies to that message will be forwarded to you here.`);
  }

  private async addReaction(origin: RoomInfo, input: Input): Promise<ToolResult> {
    const id = str(input, "message_id");
    let emoji = str(input, "emoji");
    if (!id || !emoji) return fail("message_id and emoji are required");
    const m = await this.core.chat.getMessage(id);
    if (!m) return fail(`Message ${id} not found.`);
    const room = await this.readableRoom(origin, m.roomId === origin.id ? undefined : m.roomId);
    if (typeof room === "string") return fail(room);
    emoji = `:${emoji.replace(/:/g, "")}:`;
    await this.core.chat.react(id, emoji, true);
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
      const r = await this.core.routines.create({
        kind: "schedule",
        roomId: origin.id,
        threadId: reportIn === "thread" ? pump.rec.threadId : null,
        title,
        prompt,
        cron,
        timezone,
        createdBy: this.actor(pump),
        reportIn,
      });
      return ok(`Created routine ${r.id}:\n${describeRoutine(r, await this.core.webhookBase())}`);
    } catch (err) {
      return fail(errText(err));
    }
  }

  private async createWebhook(pump: SessionPump, origin: RoomInfo, input: Input): Promise<ToolResult> {
    const title = str(input, "title");
    const prompt = str(input, "prompt");
    if (!title || !prompt) return fail("title and prompt are required");
    const r = await this.core.routines.create({
      kind: "webhook",
      roomId: origin.id,
      threadId: null,
      title,
      prompt,
      createdBy: this.actor(pump),
      reportIn: "channel",
    });
    const url = `${await this.core.webhookBase()}/${r.id}`;
    return ok(
      `Created webhook trigger ${r.id}. Configure the sender with:\n- URL: ${url}\n- Method: POST (JSON or text body)\n- Header: X-Routine-Secret: ${r.secret}\nTell the person to copy the secret now; treat it like a password. Don't repeat it elsewhere.`,
    );
  }

  private async followChannel(pump: SessionPump, origin: RoomInfo, input: Input): Promise<ToolResult> {
    const { chat, store, config } = this.core;
    const ref = str(input, "channel");
    const instructions = str(input, "instructions");
    if (!ref || !instructions) return fail("channel and instructions are required");
    const target = await chat.roomByRef(ref);
    if (!target) return fail(`No room named ${ref}.`);
    if (target.id === origin.id) return fail("That is the current room.");
    if (target.type !== "c") return fail(`${target.label} is not a public channel; I can only follow public channels.`);
    if (!(await chat.isMember(target.id))) return fail(`I'm not a member of ${target.label}; someone needs to add me there first.`);
    let threadId = pump.rec.threadId;
    let reportIn: "thread" | "channel" = "thread";
    if (!threadId) {
      // Channel-level follow: anchor a thread for the forwarded updates.
      threadId = await chat.post(origin.id, `:satellite: Following ${target.label}: ${truncate(instructions, 300)}`);
      reportIn = "channel";
      await store.recordPosted({ msgId: threadId, sessionId: pump.rec.id, roomId: origin.id, threadId, kind: "notice" });
    }
    const r = await this.core.routines.create({
      kind: "follow",
      roomId: origin.id,
      threadId,
      title: `Follow ${target.label}`,
      prompt: instructions,
      watchRoomId: target.id,
      createdBy: this.actor(pump),
      reportIn,
    });
    const expiry = reportIn === "thread" ? ` It ends after this thread is quiet for ${config.routines.followExpiryDays} days.` : "";
    return ok(`Following ${target.label} (routine ${r.id}). New messages there are forwarded to thread ${threadId}.${expiry}`);
  }

  private async listRoutines(origin: RoomInfo, input: Input): Promise<ToolResult> {
    const room = await this.readableRoom(origin, str(input, "channel"));
    if (typeof room === "string") return fail(room);
    const list = await this.core.store.routinesInRoom(room.id);
    if (!list.length) return ok(`No routines in ${room.label}.`);
    const base = await this.core.webhookBase();
    return ok(`Routines in ${room.label}:\n${list.map((r) => describeRoutine(r, base)).join("\n")}`);
  }

  private async ownRoutine(origin: RoomInfo, id: string | undefined): Promise<RoutineRecord | string> {
    if (!id) return "routine_id is required";
    const r = await this.core.store.routine(id);
    if (!r) return `No routine ${id}.`;
    if (r.roomId !== origin.id) return "That routine belongs to another room; change it from there.";
    return r;
  }

  private async updateRoutine(pump: SessionPump, origin: RoomInfo, input: Input): Promise<ToolResult> {
    const r = await this.ownRoutine(origin, str(input, "routine_id"));
    if (typeof r === "string") return fail(r);
    try {
      const updated = await this.core.routines.update(r.id, {
        enabled: typeof input.enabled === "boolean" ? input.enabled : undefined,
        cron: str(input, "schedule_cron"),
        timezone: str(input, "timezone"),
        title: str(input, "title"),
        prompt: str(input, "prompt"),
      });
      await this.core.store.audit({ roomId: origin.id, sessionId: pump.id, actor: this.actor(pump), action: "routine.update", detail: { id: r.id } });
      return ok(`Updated:\n${describeRoutine(updated, await this.core.webhookBase())}`);
    } catch (err) {
      return fail(errText(err));
    }
  }

  private async deleteRoutine(pump: SessionPump, origin: RoomInfo, input: Input): Promise<ToolResult> {
    const r = await this.ownRoutine(origin, str(input, "routine_id"));
    if (typeof r === "string") return fail(r);
    await this.core.routines.remove(r.id);
    await this.core.store.audit({ roomId: origin.id, sessionId: pump.id, actor: this.actor(pump), action: "routine.delete", detail: { id: r.id, title: r.title } });
    return ok(`Deleted routine ${r.id} (${r.title}).`);
  }

  // ------------------------------------------------------------------ sessions and access

  private async listSessions(origin: RoomInfo, input: Input): Promise<ToolResult> {
    const list = await this.core.store.sessionsInRoom(origin.id, num(input, "limit", 10, 1, 50));
    if (!list.length) return ok("No earlier sessions in this room.");
    return ok(
      list
        .map(
          (s) =>
            `- ${s.id}: ${s.kind}${s.threadId ? ` in thread ${s.threadId}` : ""}${s.title ? `, "${s.title}"` : ""}, started ${hhmm(s.createdAt)}${s.createdBy ? ` by @${s.createdBy}` : ""}, ${s.status}`,
        )
        .join("\n"),
    );
  }

  private async readTranscript(origin: RoomInfo, input: Input): Promise<ToolResult> {
    const id = str(input, "session_id");
    const s = id ? await this.core.store.session(id) : undefined;
    if (!s || s.roomId !== origin.id) return fail("No session with that ID in this room.");
    const { chat } = this.core;
    let msgs: ChatMessage[];
    if (s.threadId) {
      const root = await chat.getMessage(s.threadId);
      msgs = (root ? [root] : []).concat(await chat.threadReplies(s.threadId, 200));
    } else {
      msgs = await chat.history(origin.id, { limit: 100, after: new Date(s.createdAt), before: new Date(s.lastActivityAt + 60000) });
    }
    return ok(
      msgs
        .filter((m) => !m.type)
        .map((m) => this.line(m))
        .join("\n") || "No messages found.",
    );
  }

  async describeAccess(room: RoomInfo, pump?: SessionPump): Promise<string> {
    const { config, store, sessions } = this.core;
    const s = sessions.settingsFor(room);
    const lines: string[] = [`*What Claude can reach from ${room.label}*`];
    if (!s.enabled) lines.push("- Claude is turned off for this room by an admin.");
    if (room.type !== "d") lines.push(`- Participation: ${(await store.channel(room.id)).participation || s.participation}`);
    lines.push(`- Model: ${s.model}${s.allowFastMode ? " (fast mode available)" : ""}`);
    lines.push(
      `- Connectors: ${s.mcpServers.length ? s.mcpServers.map((m) => `${m.name}${m.permission === "always_ask" ? " (asks before each call)" : ""}`).join(", ") : "none"}`,
    );
    const repos = s.repositories.map((r) => `${r.url}${r.token ? "" : " (token missing)"}`);
    lines.push(`- Repositories: ${repos.length ? repos.join(", ") : "none"}`);
    const web = [s.webSearch ? "search" : "", s.webFetch ? "fetch" : ""].filter(Boolean);
    lines.push(`- Web: ${web.join(" and ") || "off"}${web.length && s.webAllowedDomains.length ? ` (only ${s.webAllowedDomains.join(", ")})` : ""}`);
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
    const routines = await store.routinesInRoom(room.id);
    lines.push(`- Routines here: ${routines.length}`);
    const month = await store.monthSpendCents(room.id);
    lines.push(
      `- Spend this month here: ${formatUsd(month)}${s.monthlySpendLimitUsd ? ` of ${formatUsd(s.monthlySpendLimitUsd * 100)}` : ""}${
        config.spend.monthlyLimitUsd ? ` (server limit ${formatUsd(config.spend.monthlyLimitUsd * 100)})` : ""
      }`,
    );
    if (s.sessionBudgetUsd) lines.push(`- Budget per session: ${formatUsd(s.sessionBudgetUsd * 100)}`);
    if (pump && pump.rec.profile === "worker") lines.push(`- This session: ${pump.rec.model}${pump.rec.fast ? " (fast)" : ""}`);
    return lines.join("\n");
  }

  private async setParticipation(pump: SessionPump, origin: RoomInfo, input: Input): Promise<ToolResult> {
    const mode = str(input, "mode") as Participation | undefined;
    if (!mode || PARTICIPATION_MODES.indexOf(mode) < 0) return fail(`mode must be one of ${PARTICIPATION_MODES.join(", ")}`);
    const result = await this.applyParticipation(origin, mode, this.actor(pump));
    return result.ok ? ok(result.message) : fail(result.message);
  }

  async applyParticipation(room: RoomInfo, mode: Participation | null, actor: string | null): Promise<{ ok: boolean; message: string }> {
    if (room.type === "d") return { ok: false, message: "Participation modes apply to channels, not direct messages." };
    const s = this.core.sessions.settingsFor(room);
    if (s.memberEdits === "block") return { ok: false, message: "An admin has locked this channel's settings; ask them to change participation." };
    await this.core.store.updateChannel(room.id, { participation: mode, messagesSincePost: 0 });
    await this.core.store.audit({ roomId: room.id, actor, action: "participation.set", detail: { mode } });
    return { ok: true, message: `Participation in ${room.label} is now ${mode || `the configured default (${s.participation})`}.` };
  }

  // ------------------------------------------------------------------ worker-only

  private async updateChecklist(pump: SessionPump, input: Input): Promise<ToolResult> {
    const raw = Array.isArray(input.items) ? (input.items as unknown[]) : [];
    const items: ChecklistItem[] = [];
    for (const i of raw) {
      if (!i || typeof (i as any).text !== "string") continue;
      const status = String((i as any).status);
      items.push({ text: truncate((i as any).text, 200), status: (CHECKLIST_STATUSES.indexOf(status) >= 0 ? status : "pending") as ChecklistItem["status"] });
      if (items.length >= 30) break;
    }
    if (!items.length) return fail("items must be a non-empty list");
    await pump.updateChecklist(str(input, "title"), items);
    return ok("Checklist updated.");
  }

  // ------------------------------------------------------------------ router-only

  private async rootOf(origin: RoomInfo, messageId: string | undefined): Promise<ChatMessage | string> {
    if (!messageId) return "message_id is required";
    const m = await this.core.chat.getMessage(messageId);
    if (!m || m.roomId !== origin.id) return `Message ${messageId} is not in ${origin.label}.`;
    return m;
  }

  private async replyInThread(pump: SessionPump, origin: RoomInfo, input: Input): Promise<ToolResult> {
    const text = str(input, "text");
    const m = await this.rootOf(origin, str(input, "message_id"));
    if (typeof m === "string") return fail(m);
    if (!text) return fail("text is required");
    await pump.postReply(text, { threadId: m.threadId || m.id });
    pump.markMentionHandled(m.id);
    await this.core.store.updateChannel(origin.id, { messagesSincePost: 0, lastPostAt: Date.now() });
    return ok("Replied.");
  }

  private async startWorkingSession(pump: SessionPump, origin: RoomInfo, input: Input): Promise<ToolResult> {
    const { sessions, store, chat, config } = this.core;
    const m = await this.rootOf(origin, str(input, "message_id"));
    if (typeof m === "string") return fail(m);
    const task = str(input, "task");
    if (!task) return fail("task is required");
    const tmid = m.threadId || m.id;
    const existing = await sessions.active("thread", origin.id, tmid);
    if (existing) {
      await sessions.deliver(existing, { text: `[From the channel session] ${task}`, author: m.author.username });
      pump.markMentionHandled(m.id);
      return ok(`A working session is already running in thread ${tmid}; passed the brief to it.`);
    }
    const rawTitle = str(input, "title");
    const thread = await store.thread(`${origin.id}:${tmid}`);
    const session = await sessions.start({
      kind: "thread",
      room: origin,
      threadId: tmid,
      createdBy: m.author.username,
      origin: "router",
      title: rawTitle ? rawTitle.slice(0, 60) : null,
      fast: thread.fast,
    });
    const context: string[] = [];
    if (m.threadId) {
      const replies = await chat.threadReplies(tmid, config.sessions.threadContextMessages);
      context.push("Thread so far, oldest first:", ...replies.map((r) => this.line(r)));
    }
    const text = [`Brief from the channel session: ${task}`, "", `Original message from @${m.author.username} (id ${m.id}):`, m.text || ""]
      .concat(context.length ? [""].concat(context) : [])
      .join("\n");
    await sessions.deliver(session, { text, files: await downloadFiles(chat, m, this.core.log), author: m.author.username });
    pump.markMentionHandled(m.id);
    await store.updateChannel(origin.id, { messagesSincePost: 0, lastPostAt: Date.now() });
    return ok(`Started a working session in thread ${tmid}.`);
  }

  private async handoff(pump: SessionPump, origin: RoomInfo, input: Input): Promise<ToolResult> {
    const threadId = str(input, "thread_id");
    const note = str(input, "note");
    if (!threadId || !note) return fail("thread_id and note are required");
    const s = await this.core.sessions.active("thread", origin.id, threadId);
    if (!s) return fail(`No working session is active in thread ${threadId}.`);
    await this.core.sessions.deliver(s, { text: `[Passed on from the channel] ${note}`, author: pump.state.lastAuthor || undefined });
    for (const id of pump.pendingMentionIds()) pump.markMentionHandled(id);
    return ok("Passed on.");
  }
}
