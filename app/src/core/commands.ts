import type { ChatMessage, RoomInfo } from "../ports";
import { monthKey, type SessionRecord } from "../store";
import { PARTICIPATION_MODES, type Participation } from "../config/config";
import type { Core } from "./core";
import type { Actor } from "./access";
import { crossPostRule } from "./access";
import { describeRoutine } from "./tools";
import { escapeRegex, formatUsd, hhmm, transcriptLine, truncate } from "./format";
import { SessionPump } from "./pump";

export interface ParsedCommand {
  name: string;
  args: string;
}

export const COMMANDS = [
  "help",
  "configure",
  "panel",
  "restart",
  "status",
  "stop",
  "mute",
  "unmute",
  "fast",
  "feedback",
  "scheduled",
  "routines",
  "fork",
  "approve",
  "deny",
  "admin",
];

/** "@claude !fast on" or "!fast on" -> { name: "fast", args: "on" }. Unknown "!words" are not commands. */
export function parseCommand(text: string, botUsername: string): ParsedCommand | null {
  const t = (text || "").trim().replace(new RegExp(`^@${escapeRegex(botUsername)}(?![\\w.-]*\\w)[:,]?\\s*`, "i"), "");
  const m = /^!([a-z]+)\b\s*([\s\S]*)$/i.exec(t);
  if (!m) return null;
  const name = m[1].toLowerCase();
  if (COMMANDS.indexOf(name) < 0) return null;
  return { name, args: m[2].trim() };
}

/** "/claude fast on" -> command; "/claude summarize this" -> a request (null). */
export function parseSlashArgs(args: string[]): ParsedCommand | null {
  if (!args.length) return { name: "help", args: "" };
  const name = args[0].toLowerCase().replace(/^!/, "");
  if (COMMANDS.indexOf(name) < 0) return null;
  return { name, args: args.slice(1).join(" ").trim() };
}

export function helpText(bot: string): string {
  return [
    `*Claude in Rocket.Chat*`,
    `Mention @${bot} in a channel or thread, or send me a direct message. I answer in a thread under your message; anyone in the thread can reply to steer the work. You can also pick *Ask Claude* in a message's menu, or open the *Claude* panel from the room's toolbar.`,
    ``,
    `*Commands*: \`/claude <command>\`, or in a message \`@${bot} !<command>\` (in DMs and in threads I'm working in, \`!<command>\` alone works).`,
    `- \`help\` this message`,
    `- \`status\` what I'm doing here and what it cost (only you see it)`,
    `- \`stop\` stop the current work in this thread (or press Stop, or react with :octagonal_sign: on any of my messages)`,
    `- \`restart\` start fresh here; my next reply rereads the thread`,
    `- \`fast on|off\` faster output in this thread, at a higher price`,
    `- \`mute\` / \`unmute\` in a thread: only answer when tagged; in a channel: switch to mention-only`,
    `- \`configure\` show what I can reach here; \`configure participation <${PARTICIPATION_MODES.join("|")}|default>\``,
    `- \`panel\` open the Claude panel for this room`,
    `- \`routines [#channel]\` list scheduled routines, webhook triggers and follows (\`scheduled\` works too)`,
    `- \`fork [#channel] <request>\` start a new thread that carries this thread's context`,
    `- \`approve <id>\` / \`deny <id> [reason]\` answer an approval request (the buttons do the same)`,
    `- \`feedback <text>\` send feedback to the admins`,
    `- \`admin usage [YYYY-MM]|audit [#room] [n]|sessions|close <id>|memory [name]\` for Rocket.Chat admins: spend, audit log, sessions and memory across the server (only you see it)`,
    ``,
    `\`/claude <anything else>\` is a request: I start a thread for it here.`,
  ].join("\n");
}

/** For admins: the advanced configuration's errors (the JSON is ignored while it has any). */
export async function configErrorsNotice(core: Core, userId: string): Promise<string | undefined> {
  const errors = core.config.advancedErrors;
  if (!errors.length) return undefined;
  const user = await core.chat.user({ id: userId });
  if (!user || user.roles.indexOf("admin") < 0) return undefined;
  return [":warning: The advanced configuration (JSON) has errors and is ignored until they are fixed:"].concat(errors.slice(0, 10).map((e) => `- ${e}`)).join("\n");
}

export interface CommandContext {
  room: RoomInfo;
  author: Actor;
  /** Thread the command was sent in. */
  threadId: string | null;
  /** The message that carried the command (text commands). */
  messageId?: string;
  /** Slash commands: lets the app open a modal or the panel. */
  triggerId?: string;
  via: "message" | "slash";
  /** Active session of the thread the command was sent in, if any. */
  threadSession?: SessionRecord;
}

export class CommandRunner {
  constructor(private readonly core: Core) {}

  /** Thread the answer to a text command goes in. */
  private replyThread(ctx: CommandContext): string | null {
    if (ctx.threadId) return ctx.threadId;
    if (ctx.room.type === "d" && !ctx.room.isGroupDm) return null;
    return ctx.messageId || null;
  }

  /** Visible answer for text commands; private (ephemeral) answer for slash commands. */
  private async reply(ctx: CommandContext, text: string): Promise<void> {
    if (ctx.via === "slash") {
      await this.core.chat.ephemeral(ctx.author.id, ctx.room.id, text, { threadId: ctx.threadId });
      return;
    }
    await this.core.chat.post(ctx.room.id, text, { threadId: this.replyThread(ctx) });
  }

  private async privately(ctx: CommandContext, text: string): Promise<void> {
    await this.core.chat.ephemeral(ctx.author.id, ctx.room.id, text, { threadId: ctx.threadId });
  }

  private async ack(ctx: CommandContext, emoji: string, text: string): Promise<void> {
    if (ctx.via === "message" && ctx.messageId) await this.core.chat.react(ctx.messageId, emoji).catch(() => undefined);
    else await this.privately(ctx, text);
  }

  /** The session a thread- or DM-scoped command applies to. */
  private async scopedSession(ctx: CommandContext): Promise<SessionRecord | undefined> {
    if (ctx.threadSession) return ctx.threadSession;
    if (ctx.threadId) return this.core.sessions.active("thread", ctx.room.id, ctx.threadId);
    if (ctx.room.type === "d" && !ctx.room.isGroupDm) return this.core.sessions.active("dm", ctx.room.id, null);
    return undefined;
  }

  private threadStateKey(ctx: CommandContext): string | undefined {
    if (ctx.threadId) return `${ctx.room.id}:${ctx.threadId}`;
    if (ctx.room.type === "d" && !ctx.room.isGroupDm) return `${ctx.room.id}:dm`;
    return undefined;
  }

  async run(cmd: ParsedCommand, ctx: CommandContext): Promise<void> {
    const { store, log } = this.core;
    await store.audit({
      roomId: ctx.room.id,
      threadId: ctx.threadId,
      actor: ctx.author.username,
      action: `command.${cmd.name}`,
      detail: cmd.args ? { args: cmd.args.slice(0, 200) } : undefined,
    });
    try {
      switch (cmd.name) {
        case "help":
          return await this.privatelyOrReply(ctx, helpText(this.core.chat.bot.username));
        case "configure":
          return await this.configure(ctx, cmd.args);
        case "panel":
          return await this.panel(ctx);
        case "restart":
          return await this.restart(ctx);
        case "status":
          return await this.status(ctx);
        case "stop":
          return await this.stop(ctx, cmd.args);
        case "mute":
        case "unmute":
          return await this.mute(ctx, cmd.name === "mute");
        case "fast":
          return await this.fast(ctx, cmd.args);
        case "feedback":
          return await this.feedback(ctx, cmd.args);
        case "scheduled":
        case "routines":
          return await this.routines(ctx, cmd.args);
        case "fork":
          return await this.fork(ctx, cmd.args);
        case "approve":
        case "deny":
          return await this.approval(ctx, cmd.name === "approve", cmd.args);
        case "admin":
          return await this.admin(ctx, cmd.args);
      }
    } catch (err) {
      log.error("command failed", cmd.name, String((err as Error) && (err as Error).stack ? (err as Error).stack : err));
      await this.reply(ctx, `:warning: That command failed: ${String((err as Error) && (err as Error).message ? (err as Error).message : err)}`).catch(() => undefined);
    }
  }

  private privatelyOrReply(ctx: CommandContext, text: string): Promise<void> {
    return ctx.via === "slash" ? this.privately(ctx, text) : this.reply(ctx, text);
  }

  private async configure(ctx: CommandContext, args: string): Promise<void> {
    const { tools, sessions, chat } = this.core;
    const m = /^participation\s+(\S+)/i.exec(args);
    if (m) {
      const value = m[1].toLowerCase();
      if (value !== "default" && PARTICIPATION_MODES.indexOf(value as Participation) < 0) {
        return this.reply(ctx, `Participation must be one of ${PARTICIPATION_MODES.join(", ")} or default.`);
      }
      const res = await tools.applyParticipation(ctx.room, value === "default" ? null : (value as Participation), ctx.author.username);
      return this.reply(ctx, res.message);
    }
    if (ctx.triggerId) {
      await this.core.interactions.openConfigure(ctx.triggerId, ctx.author, ctx.room);
      return;
    }
    const access = await tools.describeAccess(ctx.room);
    const s = sessions.settingsFor(ctx.room);
    const lines = [access, ""];
    if (ctx.room.type !== "d") {
      lines.push(
        s.memberEdits === "block"
          ? "_An admin has locked this channel's settings._"
          : `Change participation with \`/claude configure participation <${PARTICIPATION_MODES.join("|")}|default>\` or in the Claude panel.`,
      );
    }
    lines.push(`Connectors, repositories, models and limits are set by a Rocket.Chat admin in the app settings of @${chat.bot.username}.`);
    const notice = await configErrorsNotice(this.core, ctx.author.id);
    if (notice) lines.push("", notice);
    return this.reply(ctx, lines.join("\n"));
  }

  private async panel(ctx: CommandContext): Promise<void> {
    if (!ctx.triggerId) return this.reply(ctx, "Open the Claude panel from the room's toolbar, or with `/claude panel`.");
    await this.core.interactions.openPanel(ctx.triggerId, ctx.author, ctx.room);
  }

  private async restart(ctx: CommandContext): Promise<void> {
    const { sessions, config } = this.core;
    let target = await this.scopedSession(ctx);
    if (!target && !ctx.threadId && (ctx.room.type === "c" || ctx.room.type === "p")) target = await sessions.active("channel", ctx.room.id, null);
    if (!target) return this.reply(ctx, "Nothing to restart here; the next message starts fresh anyway.");
    await sessions.stop(target, ctx.author.username).catch(() => false);
    await sessions.close(target, `restart by @${ctx.author.username}`, { archive: config.sessions.archiveOnRestart });
    return this.reply(ctx, ":arrows_counterclockwise: Restarted. My next reply starts a fresh session that rereads this conversation.");
  }

  private async status(ctx: CommandContext): Promise<void> {
    const { store, sessions, runtime } = this.core;
    const s = sessions.settingsFor(ctx.room);
    const lines: string[] = [`*Claude status for ${ctx.room.label}*`];
    const cur = await this.scopedSession(ctx);
    if (cur) {
      const pump = await SessionPump.loadState(this.core, cur.id);
      const state = pump.running ? "working" : pump.waitingHuman.length ? "waiting for an approval" : pump.blockedOn.length ? "working" : "idle";
      const fresh = (await store.session(cur.id)) || cur;
      lines.push(
        `- This ${cur.kind === "dm" ? "conversation" : "thread"}: ${state}; ${cur.model}${cur.fast ? " (fast)" : ""}; cost so far ${formatUsd(fresh.costCents)}; started ${hhmm(cur.createdAt)}${
          cur.createdBy ? ` for @${cur.createdBy}` : ""
        }`,
      );
      const trace = runtime.traceUrl(cur.id);
      if (trace) lines.push(`- Session trace (Claude Console): ${trace}`);
      const pending = await store.pendingApprovals(cur.id);
      if (pending.length) lines.push(`- Waiting for approval: ${pending.map((a) => `\`${a.id}\``).join(", ")}`);
    } else if (ctx.threadId) {
      lines.push("- No session in this thread.");
    }
    if (ctx.room.type !== "d") {
      lines.push(`- Participation: ${(await store.channel(ctx.room.id)).participation || s.participation}`);
      const active = await store.activeThreadSessionsInRoom(ctx.room.id);
      lines.push(
        `- Working threads: ${active.length}${
          active.length
            ? ` (${active
                .slice(0, 5)
                .map((t) => t.title || t.threadId)
                .join(", ")})`
            : ""
        }`,
      );
      const ch = await sessions.active("channel", ctx.room.id, null);
      if (ch) lines.push(`- Channel session: active since ${hhmm(ch.createdAt)}`);
    }
    lines.push(
      `- Spend this month here: ${formatUsd(await store.monthSpendCents(ctx.room.id))}${s.monthlySpendLimitUsd ? ` of ${formatUsd(s.monthlySpendLimitUsd * 100)}` : ""}`,
    );
    await this.privately(ctx, lines.join("\n"));
  }

  private async stop(ctx: CommandContext, args: string): Promise<void> {
    const { sessions } = this.core;
    let target = await this.scopedSession(ctx);
    if (!target && args) target = await sessions.active("thread", ctx.room.id, args.split(/\s+/)[0]);
    if (!target) {
      return this.reply(ctx, "Nothing is running here. In a channel, use `/claude stop` inside the working thread, press Stop, or react with :octagonal_sign: on one of my messages.");
    }
    const stopped = await sessions.stop(target, ctx.author.username);
    if (!stopped) await this.reply(ctx, "I'm not working on anything here right now.");
    else if (ctx.via === "slash") await this.privately(ctx, ":octagonal_sign: Stopping.");
  }

  private async mute(ctx: CommandContext, mute: boolean): Promise<void> {
    const key = ctx.threadId ? `${ctx.room.id}:${ctx.threadId}` : undefined;
    if (key) {
      await this.core.store.updateThread(key, { muted: mute });
      return this.reply(ctx, mute ? ":mute: Muted: in this thread I only answer when tagged." : ":speaker: Unmuted: I read every reply in this thread again.");
    }
    if (ctx.room.type === "d") return this.reply(ctx, "Muting applies to threads and channels.");
    const res = await this.core.tools.applyParticipation(ctx.room, mute ? "mention_only" : null, ctx.author.username);
    return this.reply(ctx, res.message);
  }

  private async fast(ctx: CommandContext, args: string): Promise<void> {
    const { store, sessions, config } = this.core;
    const key = this.threadStateKey(ctx);
    if (!key) return this.reply(ctx, "Fast mode applies to a thread: use `/claude fast on` inside the thread.");
    const s = sessions.settingsFor(ctx.room);
    const cur = (await store.thread(key)).fast;
    const want = /^off\b/i.test(args) ? false : /^on\b/i.test(args) ? true : !cur;
    if (want && !s.allowFastMode) return this.reply(ctx, "Fast mode is turned off for this room by an admin.");
    await store.updateThread(key, { fast: want });
    const session = await this.scopedSession(ctx);
    if (session && session.fast !== want) {
      await sessions.stop(session, ctx.author.username).catch(() => false);
      await sessions.close(session, `fast ${want ? "on" : "off"}`, { archive: config.sessions.archiveOnRestart });
    }
    return this.reply(
      ctx,
      want
        ? ":zap: Fast mode on for this thread: faster output, at a higher price per token. It applies from my next reply (a fresh session that rereads the thread)."
        : "Fast mode off for this thread. It applies from my next reply.",
    );
  }

  private async feedback(ctx: CommandContext, text: string): Promise<void> {
    if (!text) return this.reply(ctx, "Add your feedback after the command, e.g. `/claude feedback the summary missed the action items`.");
    await this.core.store.audit({
      roomId: ctx.room.id,
      threadId: ctx.threadId,
      sessionId: ctx.threadSession ? ctx.threadSession.id : null,
      actor: ctx.author.username,
      action: "feedback",
      detail: { text },
    });
    this.core.log.info("feedback", ctx.room.label, ctx.author.username, text);
    await this.ack(ctx, ":white_check_mark:", "Thanks, your feedback was recorded for the admins.");
  }

  private async routines(ctx: CommandContext, args: string): Promise<void> {
    const { chat, store } = this.core;
    let room = ctx.room;
    if (args) {
      const r = await chat.roomByRef(args.split(/\s+/)[0]);
      if (!r) return this.reply(ctx, `No room named ${args}.`);
      if (r.id !== ctx.room.id && (r.type !== "c" || !(await chat.isMember(r.id)))) return this.reply(ctx, `I can only list routines of public channels I'm in, or of this room.`);
      room = r;
    }
    const list = await store.routinesInRoom(room.id);
    if (!list.length) {
      return this.reply(ctx, `No routines in ${room.label}. Ask me to set one up, e.g. "every weekday at 9:00 Berlin time, summarize yesterday's messages here".`);
    }
    const base = await this.core.webhookBase();
    return this.reply(ctx, `*Routines in ${room.label}*\n${list.map((r) => describeRoutine(r, base)).join("\n")}`);
  }

  private async fork(ctx: CommandContext, args: string): Promise<void> {
    const { chat, sessions, config, store } = this.core;
    let target = ctx.room;
    let prompt = args;
    const first = /^(#\S+)\s*([\s\S]*)$/.exec(args);
    if (first) {
      const r = await chat.roomByRef(first[1]);
      if (!r) return this.reply(ctx, `No room named ${first[1]}.`);
      target = r;
      prompt = first[2];
    }
    if (!prompt.trim()) return this.reply(ctx, "Say what the new thread should do, e.g. `/claude fork #ops turn this into a runbook`.");
    if (target.id !== ctx.room.id) {
      const rule = crossPostRule(ctx.room, target, sessions.settingsFor(ctx.room), await chat.isMember(target.id), chat.bot.username);
      if (!rule.ok) return this.reply(ctx, rule.reason);
    }
    const sourceLines: string[] = [];
    let source: ChatMessage[];
    if (ctx.threadId) {
      const root = await chat.getMessage(ctx.threadId);
      source = (root ? [root] : []).concat(await chat.threadReplies(ctx.threadId, config.sessions.threadContextMessages));
    } else {
      source = (await chat.history(ctx.room.id, { limit: 20 })).filter((m) => !m.threadId);
    }
    for (const m of source) if (!m.type && m.id !== ctx.messageId) sourceLines.push(transcriptLine(m, chat.bot.id));
    const linkTarget = ctx.threadId || ctx.messageId;
    const link = ctx.room.type === "d" || !linkTarget ? undefined : await chat.permalink(ctx.room.id, linkTarget);
    const anchor = await chat.post(target.id, `:twisted_rightwards_arrows: @${ctx.author.username} forked a conversation${link ? ` from [${ctx.room.label}](${link})` : ""}: ${prompt}`);
    const session = await sessions.start({ kind: "thread", room: target, threadId: anchor, createdBy: ctx.author.username, origin: "fork", title: null });
    await store.recordPosted({ msgId: anchor, sessionId: session.id, roomId: target.id, threadId: anchor, kind: "notice" });
    await sessions.deliver(session, {
      text: [`Forked from ${ctx.room.label}. Earlier conversation, oldest first:`]
        .concat(sourceLines)
        .concat(["", `Request from @${ctx.author.username}: ${prompt}`])
        .join("\n"),
      author: ctx.author.username,
    });
    if (target.id !== ctx.room.id || ctx.via === "slash") await this.reply(ctx, `Forked into ${target.label}: ${await chat.permalink(target.id, anchor)}`);
  }

  private async approval(ctx: CommandContext, approve: boolean, args: string): Promise<void> {
    const parts = args.split(/\s+/).filter(Boolean);
    const id = parts[0];
    if (!id) return this.reply(ctx, `Usage: \`/claude ${approve ? "approve" : "deny"} <id>\``);
    const res = await this.core.sessions.decide(id, approve, ctx.author, ctx.room.id, parts.slice(1).join(" ") || undefined);
    if (!res.ok) return this.reply(ctx, res.message);
    await this.ack(ctx, approve ? ":white_check_mark:" : ":no_entry_sign:", res.message);
  }

  /** Server-wide views for Rocket.Chat admins, always answered privately. */
  private async admin(ctx: CommandContext, args: string): Promise<void> {
    const { chat, store, runtime, sessions } = this.core;
    const user = await chat.user({ id: ctx.author.id });
    if (!user || user.roles.indexOf("admin") < 0) return this.privately(ctx, "Only Rocket.Chat admins can use `admin`.");
    const words = args.split(/\s+/).filter(Boolean);
    const sub = (words.shift() || "").toLowerCase();
    const labels: { [id: string]: string } = {};
    const label = async (roomId: string | null): Promise<string> => {
      if (!roomId) return "server";
      if (!labels[roomId]) {
        const r = await chat.room(roomId);
        labels[roomId] = r ? r.label : roomId;
      }
      return labels[roomId];
    };
    switch (sub) {
      case "usage": {
        const month = /^\d{4}-\d{2}$/.test(words[0] || "") ? words[0] : monthKey();
        const rows = await store.spendByRoom(month);
        const total = rows.reduce((sum, r) => sum + r.cents, 0);
        const limit = this.core.config.spend.monthlyLimitUsd;
        const lines = [`*Claude spend in ${month}*: ${formatUsd(total)}${limit ? ` of ${formatUsd(limit * 100)}` : ""}`];
        for (const r of rows.slice(0, 30)) lines.push(`- ${await label(r.roomId)}: ${formatUsd(r.cents)}`);
        if (rows.length > 30) lines.push(`- ... and ${rows.length - 30} more rooms`);
        return this.privately(ctx, lines.join("\n"));
      }
      case "audit": {
        let roomId: string | undefined;
        let n = 30;
        for (const w of words) {
          if (/^\d+$/.test(w)) n = Math.min(Number(w), 100);
          else {
            const r = await chat.roomByRef(w);
            if (!r) return this.privately(ctx, `No room named ${w}.`);
            roomId = r.id;
          }
        }
        const rows = await store.auditLog({ roomId, limit: n });
        if (!rows.length) return this.privately(ctx, "No audit entries.");
        const lines = [`*Audit log${roomId ? ` for ${await label(roomId)}` : ""}*, newest first`];
        for (const e of rows) {
          const detail = e.detail == null ? "" : ` ${truncate(typeof e.detail === "string" ? e.detail : JSON.stringify(e.detail), 200)}`;
          lines.push(`- ${hhmm(e.at)} ${e.actor ? `@${e.actor}` : "app"} ${e.action} in ${await label(e.roomId)}${detail}`);
        }
        return this.privately(ctx, lines.join("\n"));
      }
      case "sessions": {
        const list = await store.activeSessions();
        if (!list.length) return this.privately(ctx, "No active sessions.");
        const lines = [`*Active sessions* (${list.length})`];
        for (const r of list.slice(0, 40)) {
          const trace = runtime.traceUrl(r.id);
          lines.push(
            `- ${r.kind} in ${await label(r.roomId)}${r.threadId && r.kind !== "channel" ? ` (thread ${r.threadId})` : ""}: ${r.title || "untitled"}${
              r.createdBy ? `, for @${r.createdBy}` : ""
            }, since ${hhmm(r.createdAt)}, ${formatUsd(r.costCents)}, id \`${r.id}\`${trace ? `, ${trace}` : ""}`,
          );
        }
        return this.privately(ctx, lines.join("\n"));
      }
      case "close": {
        const id = words[0];
        const rec = id ? await store.session(id) : undefined;
        if (!rec || rec.status !== "active") return this.privately(ctx, `No active session \`${id || ""}\`.`);
        await sessions.stop(rec, ctx.author.username).catch(() => false);
        await sessions.close(rec, `closed by admin @${ctx.author.username}`, { archive: true });
        return this.privately(ctx, `Closed and archived \`${rec.id}\`.`);
      }
      case "memory": {
        const stores = await store.memoryStores();
        if (!words[0]) {
          if (!stores.length) return this.privately(ctx, "No memory stores yet.");
          return this.privately(ctx, ["*Memory stores*"].concat(stores.map((m) => `- ${m.name} (\`${m.storeId}\`)`)).join("\n"));
        }
        const m = stores.filter((x) => x.name === words[0] || x.storeId === words[0])[0];
        if (!m) return this.privately(ctx, `No memory store named ${words[0]}.`);
        const memories = await runtime.listMemories(m.storeId);
        if (!memories.length) return this.privately(ctx, `${m.name} is empty.`);
        const lines = [`*${m.name}*`];
        for (const mem of memories.slice(0, 30)) lines.push(`- \`${mem.path}\`: ${truncate((mem.content || "").replace(/\s+/g, " ").trim(), 300)}`);
        if (memories.length > 30) lines.push(`- ... and ${memories.length - 30} more`);
        return this.privately(ctx, lines.join("\n"));
      }
    }
    return this.privately(ctx, "Usage: `/claude admin usage [YYYY-MM]`, `admin audit [#room] [n]`, `admin sessions`, `admin close <session id>`, `admin memory [name]`.");
  }
}
