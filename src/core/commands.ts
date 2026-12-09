import type { RcMessage } from "../rocketchat/types.js";
import type { SessionRecord } from "../store/db.js";
import { PARTICIPATION_MODES, type Participation } from "../config.js";
import type { Core } from "./context.js";
import type { RoomInfo } from "./chat.js";
import type { Actor } from "./access.js";
import { crossPostRule } from "./access.js";
import { describeRoutine } from "./tools.js";
import { formatUsd, hhmm, transcriptLine } from "./format.js";
import { log } from "../log.js";

export interface ParsedCommand {
  name: string;
  args: string;
}

export const COMMANDS = [
  "help",
  "configure",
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
] as const;

function esc(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** "@claude !fast on" or "!fast on" -> { name: "fast", args: "on" }. Unknown "!words" are not commands. */
export function parseCommand(text: string, botUsername: string): ParsedCommand | null {
  const t = (text ?? "").trim().replace(new RegExp(`^@${esc(botUsername)}\\b[:,]?\\s*`, "i"), "");
  const m = /^!([a-z]+)\b\s*([\s\S]*)$/i.exec(t);
  if (!m) return null;
  const name = m[1].toLowerCase();
  if (!(COMMANDS as readonly string[]).includes(name)) return null;
  return { name, args: m[2].trim() };
}

export function helpText(bot: string): string {
  return [
    `*Claude in Rocket.Chat*`,
    `Tag @${bot} in a channel or thread, or send me a direct message. I answer in a thread under your message; anyone in the thread can reply to steer the work.`,
    ``,
    `*Commands* (in channels start with @${bot}; in DMs and in threads I'm working in, the command alone works):`,
    `- \`!help\` this message`,
    `- \`!status\` what I'm doing here and what it cost, sent to you as a DM`,
    `- \`!stop\` stop the current work in this thread (or react with :octagonal_sign: on any of my messages)`,
    `- \`!restart\` start fresh here; my next reply rereads the thread`,
    `- \`!fast on|off\` faster output in this thread, at a higher price`,
    `- \`!mute\` / \`!unmute\` in a thread: only answer when tagged; in a channel: switch to mention-only`,
    `- \`!configure\` show what I can reach here; \`!configure participation <${PARTICIPATION_MODES.join("|")}|default>\``,
    `- \`!routines [#channel]\` list scheduled routines, webhook triggers and follows (\`!scheduled\` works too)`,
    `- \`!fork [#channel] <request>\` start a new thread that carries this thread's context`,
    `- \`!approve <id>\` / \`!deny <id> [reason]\` answer an approval request`,
    `- \`!feedback <text>\` send feedback to the admins`,
  ].join("\n");
}

export interface CommandContext {
  msg: RcMessage;
  room: RoomInfo;
  author: Actor;
  /** Active session of the thread the command was sent in, if any. */
  threadSession?: SessionRecord;
}

export class CommandRunner {
  constructor(private readonly core: Core) {}

  private replyTarget(ctx: CommandContext): string | undefined {
    if (ctx.msg.tmid) return ctx.msg.tmid;
    if (ctx.room.type === "d" && !ctx.room.isGroupDm) return undefined;
    return ctx.msg._id;
  }

  private async reply(ctx: CommandContext, text: string): Promise<void> {
    await this.core.chat.post(ctx.room.id, text, { tmid: this.replyTarget(ctx) });
  }

  /** The session a thread- or DM-scoped command applies to. */
  private scopedSession(ctx: CommandContext): SessionRecord | undefined {
    if (ctx.threadSession) return ctx.threadSession;
    if (!ctx.msg.tmid && ctx.room.type === "d" && !ctx.room.isGroupDm) return this.core.sessions.active("dm", ctx.room.id, null);
    return undefined;
  }

  private threadStateKey(ctx: CommandContext): string | undefined {
    if (ctx.msg.tmid) return `${ctx.room.id}:${ctx.msg.tmid}`;
    if (ctx.room.type === "d" && !ctx.room.isGroupDm) return `${ctx.room.id}:dm`;
    return undefined;
  }

  async run(cmd: ParsedCommand, ctx: CommandContext): Promise<void> {
    const { store } = this.core;
    store.audit({ roomId: ctx.room.id, threadId: ctx.msg.tmid ?? null, actor: ctx.author.username, action: `command.${cmd.name}`, detail: cmd.args ? { args: cmd.args.slice(0, 200) } : undefined });
    try {
      switch (cmd.name) {
        case "help":
          return await this.reply(ctx, helpText(this.core.chat.botUsername));
        case "configure":
          return await this.configure(ctx, cmd.args);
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
      }
    } catch (err) {
      log.error("command failed", { cmd: cmd.name, err: String((err as Error)?.stack ?? err) });
      await this.reply(ctx, `:warning: That command failed: ${String((err as Error)?.message ?? err)}`).catch(() => undefined);
    }
  }

  private async configure(ctx: CommandContext, args: string): Promise<void> {
    const m = /^participation\s+(\S+)/i.exec(args);
    if (m) {
      const value = m[1].toLowerCase();
      if (value !== "default" && !(PARTICIPATION_MODES as readonly string[]).includes(value)) {
        return this.reply(ctx, `Participation must be one of ${PARTICIPATION_MODES.join(", ")} or default.`);
      }
      const res = this.core.tools.applyParticipation(ctx.room, value === "default" ? null : (value as Participation), ctx.author.username);
      return this.reply(ctx, res.message);
    }
    const access = await this.core.tools.describeAccess(ctx.room);
    const s = this.core.sessions.settingsFor(ctx.room);
    const lines = [access, ""];
    if (ctx.room.type !== "d") {
      lines.push(
        s.memberEdits === "block"
          ? "_An admin has locked this channel's settings._"
          : `Change participation with \`@${this.core.chat.botUsername} !configure participation <${PARTICIPATION_MODES.join("|")}|default>\`.`,
      );
    }
    lines.push("Connectors, repositories, models and limits are set by a Rocket.Chat admin in the bridge's config.yaml.");
    return this.reply(ctx, lines.join("\n"));
  }

  private async restart(ctx: CommandContext): Promise<void> {
    const { sessions, config } = this.core;
    let target = this.scopedSession(ctx);
    if (!target && !ctx.msg.tmid && (ctx.room.type === "c" || ctx.room.type === "p")) target = sessions.active("channel", ctx.room.id, null);
    if (!target) return this.reply(ctx, "Nothing to restart here; the next message starts fresh anyway.");
    await sessions.stop(target, ctx.author.username).catch(() => false);
    await sessions.close(target, `restart by @${ctx.author.username}`, { archive: config.sessions.archiveOnRestart });
    return this.reply(ctx, ":arrows_counterclockwise: Restarted. My next reply starts a fresh session that rereads this conversation.");
  }

  private async status(ctx: CommandContext): Promise<void> {
    const { store, sessions, runtime, chat } = this.core;
    const s = sessions.settingsFor(ctx.room);
    const lines: string[] = [`*Claude status for ${ctx.room.label}*`];
    const cur = this.scopedSession(ctx);
    if (cur) {
      const pump = sessions.existingPump(cur.id);
      const state = pump?.running ? "working" : pump?.blockedOn.size ? "waiting for an approval" : "idle";
      lines.push(
        `- This ${cur.kind === "dm" ? "conversation" : "thread"}: ${state}; ${cur.model}${cur.fast ? " (fast)" : ""}; cost so far ${formatUsd(store.session(cur.id)?.costCents ?? 0)}; started ${hhmm(new Date(cur.createdAt))}${cur.createdBy ? ` for @${cur.createdBy}` : ""}`,
      );
      const trace = runtime.traceUrl(cur.id);
      if (trace) lines.push(`- Session trace (Claude Console): ${trace}`);
      const pending = store.pendingApprovals(cur.id);
      if (pending.length) lines.push(`- Waiting for approval: ${pending.map((a) => `\`${a.id}\``).join(", ")}`);
    } else if (ctx.msg.tmid) {
      lines.push("- No session in this thread.");
    }
    if (ctx.room.type !== "d") {
      lines.push(`- Participation: ${store.channel(ctx.room.id).participation ?? s.participation}`);
      const active = store.activeThreadSessionsInRoom(ctx.room.id);
      lines.push(`- Working threads: ${active.length}${active.length ? ` (${active.slice(0, 5).map((t) => t.title ?? t.threadId).join(", ")})` : ""}`);
      const ch = sessions.active("channel", ctx.room.id, null);
      if (ch) lines.push(`- Channel session: active since ${hhmm(new Date(ch.createdAt))}`);
    }
    lines.push(`- Spend this month here: ${formatUsd(store.monthSpendCents(ctx.room.id))}${s.monthlySpendLimitUsd ? ` of ${formatUsd(s.monthlySpendLimitUsd * 100)}` : ""}`);
    await chat.notifyUser(ctx.author.username, lines.join("\n"));
    await chat.react(ctx.msg._id, ":white_check_mark:");
  }

  private async stop(ctx: CommandContext, args: string): Promise<void> {
    const { sessions } = this.core;
    let target = this.scopedSession(ctx);
    if (!target && args) target = sessions.active("thread", ctx.room.id, args.split(/\s+/)[0]);
    if (!target) return this.reply(ctx, "Nothing is running here. In a channel, send `!stop` inside the working thread, or react with :octagonal_sign: on one of my messages.");
    const stopped = await sessions.stop(target, ctx.author.username);
    if (!stopped) await this.reply(ctx, "I'm not working on anything here right now.");
  }

  private async mute(ctx: CommandContext, mute: boolean): Promise<void> {
    const key = ctx.msg.tmid ? `${ctx.room.id}:${ctx.msg.tmid}` : undefined;
    if (key) {
      this.core.store.updateThread(key, { muted: mute });
      return this.reply(ctx, mute ? ":mute: Muted: in this thread I only answer when tagged." : ":speaker: Unmuted: I read every reply in this thread again.");
    }
    if (ctx.room.type === "d") return this.reply(ctx, "Muting applies to threads and channels.");
    const res = this.core.tools.applyParticipation(ctx.room, mute ? "mention_only" : null, ctx.author.username);
    return this.reply(ctx, res.message);
  }

  private async fast(ctx: CommandContext, args: string): Promise<void> {
    const { store, sessions, config } = this.core;
    const key = this.threadStateKey(ctx);
    if (!key) return this.reply(ctx, "Fast mode applies to a thread: send `!fast on` inside the thread.");
    const s = sessions.settingsFor(ctx.room);
    const cur = store.thread(key).fast;
    const want = /^off\b/i.test(args) ? false : /^on\b/i.test(args) ? true : !cur;
    if (want && !s.allowFastMode) return this.reply(ctx, "Fast mode is turned off for this room by an admin.");
    store.updateThread(key, { fast: want });
    const session = this.scopedSession(ctx);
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
    if (!text) return this.reply(ctx, "Add your feedback after the command, e.g. `!feedback the summary missed the action items`.");
    this.core.store.audit({ roomId: ctx.room.id, threadId: ctx.msg.tmid ?? null, sessionId: ctx.threadSession?.id ?? null, actor: ctx.author.username, action: "feedback", detail: { text } });
    log.info("feedback", { room: ctx.room.label, user: ctx.author.username, text });
    await this.core.chat.react(ctx.msg._id, ":white_check_mark:");
  }

  private async routines(ctx: CommandContext, args: string): Promise<void> {
    const { chat, store, config } = this.core;
    let room = ctx.room;
    if (args) {
      const r = await chat.roomByRef(args.split(/\s+/)[0]);
      if (!r) return this.reply(ctx, `No room named ${args}.`);
      if (r.id !== ctx.room.id && (r.type !== "c" || !chat.isMember(r.id))) return this.reply(ctx, `I can only list routines of public channels I'm in, or of this room.`);
      room = r;
    }
    const list = store.routinesInRoom(room.id);
    if (!list.length) return this.reply(ctx, `No routines in ${room.label}. Ask me to set one up, e.g. "every weekday at 9:00 Berlin time, summarize yesterday's messages here".`);
    return this.reply(ctx, `*Routines in ${room.label}*\n${list.map((r) => describeRoutine(r, config.http.publicUrl)).join("\n")}`);
  }

  private async fork(ctx: CommandContext, args: string): Promise<void> {
    const { chat, sessions, config } = this.core;
    let target = ctx.room;
    let prompt = args;
    const first = /^(#\S+)\s*([\s\S]*)$/.exec(args);
    if (first) {
      const r = await chat.roomByRef(first[1]);
      if (!r) return this.reply(ctx, `No room named ${first[1]}.`);
      target = r;
      prompt = first[2];
    }
    if (!prompt.trim()) return this.reply(ctx, "Say what the new thread should do, e.g. `!fork #ops turn this into a runbook`.");
    if (target.id !== ctx.room.id) {
      const rule = crossPostRule(ctx.room, target, sessions.settingsFor(ctx.room), chat.isMember(target.id));
      if (!rule.ok) return this.reply(ctx, rule.reason);
    }
    const sourceLines: string[] = [];
    if (ctx.msg.tmid) {
      const root = await chat.rest.getMessage(ctx.msg.tmid);
      const replies = await chat.rest.threadMessages(ctx.msg.tmid, config.sessions.threadContextMessages);
      for (const m of [...(root ? [root] : []), ...replies]) if (m._id !== ctx.msg._id) sourceLines.push(transcriptLine(m, chat.botUserId));
    } else {
      const recent = await chat.rest.history({ _id: ctx.room.id, t: ctx.room.type }, { count: 20 });
      for (const m of recent.reverse()) if (!m.t && m._id !== ctx.msg._id) sourceLines.push(transcriptLine(m, chat.botUserId));
    }
    const link = ctx.room.type === "d" ? undefined : await chat.permalink(ctx.room.id, ctx.msg.tmid ?? ctx.msg._id);
    const anchor = await chat.post(
      target.id,
      `:twisted_rightwards_arrows: @${ctx.author.username} forked a conversation${link ? ` from [${ctx.room.label}](${link})` : ""}: ${prompt}`,
    );
    const session = await sessions.start({ kind: "thread", room: target, threadId: anchor._id, createdBy: ctx.author.username, origin: "fork", title: null });
    this.core.store.recordPosted({ msgId: anchor._id, sessionId: session.id, roomId: target.id, threadId: anchor._id, kind: "notice" });
    await sessions.deliver(session, {
      text: [`Forked from ${ctx.room.label}. Earlier conversation, oldest first:`, ...sourceLines, "", `Request from @${ctx.author.username}: ${prompt}`].join("\n"),
      author: ctx.author.username,
    });
    if (target.id !== ctx.room.id) await this.reply(ctx, `Forked into ${target.label}: ${await chat.permalink(target.id, anchor._id)}`);
  }

  private async approval(ctx: CommandContext, approve: boolean, args: string): Promise<void> {
    const { store, sessions, config } = this.core;
    const [id, ...rest] = args.split(/\s+/);
    if (!id) return this.reply(ctx, `Usage: \`!${approve ? "approve" : "deny"} <id>\``);
    const a = store.approval(id);
    if (!a || a.roomId !== ctx.room.id) return this.reply(ctx, `No approval request \`${id}\` in this room.`);
    if (a.status !== "pending") return this.reply(ctx, `Request \`${id}\` was already ${a.status}.`);
    const requesterOnly = a.kind === "crosspost" || config.access.approvals === "requester";
    if (requesterOnly && a.requestedBy && a.requestedBy !== ctx.author.username) {
      return this.reply(ctx, `Only @${a.requestedBy} can answer this request.`);
    }
    await sessions.resolveApproval(a, approve ? "approved" : "denied", ctx.author.username, rest.join(" ") || undefined);
    await this.core.chat.react(ctx.msg._id, approve ? ":white_check_mark:" : ":no_entry_sign:");
  }
}
