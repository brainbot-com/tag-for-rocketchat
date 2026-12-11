import type { ChatMessage, RoomInfo } from "../ports";
import type { SessionRecord } from "../store";
import type { EffectiveSettings, Participation } from "../config/config";
import type { Core } from "./core";
import { canUse, checkSpend, type Actor } from "./access";
import { parseCommand } from "./commands";
import { channelHeader, downloadFiles, isMention, speakerText, type InboundFile } from "./inbound";
import { intro } from "./prompts";
import { transcriptLine } from "./format";
import { reviveMessage } from "./routines";
import { shared, withLock } from "./shared";
import { RuntimeError } from "../runtime/types";

export const STOP_EMOJI = [":octagonal_sign:", ":stop_sign:", ":stop_button:"];

/** What to tell a person when their work could not be handed to Claude; undefined for unexpected errors. */
export function startProblem(err: unknown): string | undefined {
  if (!(err instanceof RuntimeError)) return undefined;
  if (err.type === "configuration_error" && err.status === 401) return "Claude isn't set up yet: a Rocket.Chat admin needs to add the Anthropic API key in the app settings.";
  if (err.status === 401 || err.status === 403) return "Claude can't reach its Anthropic account right now (the API key was refused). A Rocket.Chat admin can check the app settings and logs.";
  if (err.status === 429 || err.status === 529 || err.status >= 500) return "Claude is overloaded or unavailable right now. Try again in a minute.";
  return `Claude couldn't start on this: ${err.message}`;
}

interface AmbientBuffer {
  roomId: string;
  messages: ChatMessage[];
}

/** Turns Rocket.Chat events into session work: the Claude Tag routing rules live here. */
export class MessageRouter {
  constructor(private readonly core: Core) {}

  // ------------------------------------------------------------------ entry points

  /** A new message anywhere on the server (IPostMessageSent). */
  onMessage(msg: ChatMessage): Promise<void> {
    return withLock(`room:${msg.roomId}`, () => this.handleMessage(msg));
  }

  /** A message was edited (IPostMessageUpdated). */
  onEdited(msg: ChatMessage): Promise<void> {
    return withLock(`room:${msg.roomId}`, () => this.handleEdit(msg));
  }

  /** A message was deleted (IPostMessageDeleted). */
  onDeleted(roomId: string, messageId: string): Promise<void> {
    return withLock(`room:${roomId}`, () => this.closeDeletedThread(roomId, messageId));
  }

  /** A reaction was added (IPostMessageReacted). */
  async onReaction(msg: ChatMessage, reactor: Actor, reaction: string, added: boolean): Promise<void> {
    if (!added || reactor.id === this.core.chat.bot.id) return;
    if (STOP_EMOJI.indexOf(reaction) < 0) return;
    await this.onStopReaction(msg, reactor.username);
  }

  /** Someone joined or was added to a room (IPostRoomUserJoined). */
  async onUserJoined(roomId: string, userId: string): Promise<void> {
    if (userId !== this.core.chat.bot.id) return;
    this.core.chat.forgetRoom(roomId);
    await withLock(`room:${roomId}`, () => this.onJoined(roomId));
  }

  /** Someone left or was removed from a room (IPostRoomUserLeave). */
  async onUserLeft(roomId: string, userId: string): Promise<void> {
    if (userId === this.core.chat.bot.id) this.core.chat.forgetRoom(roomId);
  }

  // ------------------------------------------------------------------ dispatch

  private async closeDeletedThread(roomId: string, msgId: string): Promise<void> {
    const s = await this.core.sessions.active("thread", roomId, msgId);
    if (!s) return;
    this.core.log.info("thread root deleted, closing session", s.id);
    await this.core.sessions.close(s, "thread root deleted", { archive: true });
  }

  private async handleMessage(msg: ChatMessage): Promise<void> {
    const { chat, sessions } = this.core;
    if (msg.author.id === chat.bot.id) return;
    if (msg.type) {
      // Rocket.Chat keeps a deleted thread root that has replies as a "message removed" stub.
      if (msg.type === "rm") await this.closeDeletedThread(msg.roomId, msg.id);
      return;
    }
    if (!(await chat.isMember(msg.roomId))) return;
    const room = await chat.room(msg.roomId);
    if (!room || room.type === "l") return;
    const settings = sessions.settingsFor(room);
    const author: Actor = { id: msg.author.id, username: msg.author.username, name: msg.author.name };
    const dm = room.type === "d" && !room.isGroupDm;
    const mentioned = !msg.isBot && (dm || isMention(msg, chat.bot.username));

    if (room.type === "c" && !msg.isBot) await this.core.routines.onChannelMessage(msg, room);

    const threadSession = msg.threadId ? await sessions.active("thread", room.id, msg.threadId) : undefined;
    const cmd = msg.isBot ? null : parseCommand(msg.text, chat.bot.username);
    if (cmd && (mentioned || dm || threadSession)) {
      if (!(await this.allowed(author, room, true))) return;
      await this.core.commands.run(cmd, { room, author, threadId: msg.threadId || null, messageId: msg.id, via: "message", threadSession });
      return;
    }

    if (!settings.enabled) {
      if (mentioned) await this.notifyDenied(author, room, `I'm not enabled in ${room.label}. A Rocket.Chat admin can turn me on for it.`);
      return;
    }

    try {
      if (msg.threadId) await this.onThreadReply(msg, room, settings, author, mentioned, threadSession);
      else await this.onTopLevel(msg, room, settings, author, mentioned);
    } catch (err) {
      const problem = startProblem(err);
      if (!problem || msg.isBot) throw err;
      this.core.log.error("could not hand the message to Claude", msg.id, String(err));
      const threadId = msg.threadId || (dm ? null : msg.id);
      await this.core.chat.ephemeral(author.id, room.id, `:warning: ${problem}`, { threadId }).catch(() => undefined);
    }
  }

  async allowed(author: Actor, room: RoomInfo, tell: boolean): Promise<boolean> {
    const d = await canUse(this.core.config, this.core.chat, author);
    if (d.ok) return true;
    if (tell && d.reason !== "bot") {
      await this.notifyDenied(author, room, `Sorry, you don't have access to Claude on this server (${d.reason}). Ask a Rocket.Chat admin if you need it.`);
    }
    this.core.log.info("access denied", author.username, room.label, d.reason);
    return false;
  }

  private async notifyDenied(author: Actor, room: RoomInfo, text: string): Promise<void> {
    const last = shared.deniedNotified[author.username] || 0;
    if (Date.now() - last < 3600000) return;
    shared.deniedNotified[author.username] = Date.now();
    await this.core.chat.ephemeral(author.id, room.id, text).catch(() => undefined);
  }

  private async spendOk(room: RoomInfo, settings: EffectiveSettings, threadId: string | null, author?: Actor): Promise<boolean> {
    const d = await checkSpend(this.core.config, this.core.store, room.id, settings);
    if (d.ok) return true;
    const text = `:money_with_wings: ${d.reason}`;
    if (author) await this.core.chat.ephemeral(author.id, room.id, text, { threadId }).catch(() => undefined);
    else await this.core.chat.post(room.id, text, { threadId }).catch(() => undefined);
    return false;
  }

  private async threadFast(roomId: string, threadId: string | null): Promise<boolean> {
    return (await this.core.store.thread(`${roomId}:${threadId || "dm"}`)).fast;
  }

  // ------------------------------------------------------------------ threads

  private async onThreadReply(
    msg: ChatMessage,
    room: RoomInfo,
    settings: EffectiveSettings,
    author: Actor,
    mentioned: boolean,
    session: SessionRecord | undefined,
  ): Promise<void> {
    const { store, sessions, chat, log } = this.core;
    const tmid = msg.threadId!;
    const state = await store.thread(`${room.id}:${tmid}`);
    if (session) {
      if (state.muted && !mentioned) return;
      if (msg.isBot || !(await this.allowed(author, room, mentioned))) return;
      await sessions.deliver(session, { text: speakerText(msg), files: await downloadFiles(chat, msg, log), author: author.username });
      return;
    }

    // A reply to something Claude cross-posted goes back to the conversation that sent it.
    const root = await store.posted(tmid);
    if (root && root.kind === "crosspost" && !msg.isBot) {
      const origin = await store.session(root.sessionId);
      if (origin && origin.status === "active") {
        const link = await chat.permalink(room.id, tmid);
        await sessions.deliver(origin, { text: `[Reply in ${room.label} to your cross-post (${link})] ${speakerText(msg)}`, author: author.username });
        return;
      }
    }

    const key = `th:${room.id}:${tmid}`;
    const wasHere = state.participated || !!(await store.lastSessionForKey(key));
    if (msg.isBot || !(mentioned || (wasHere && !state.muted))) return;
    if (!(await this.allowed(author, room, mentioned))) return;
    if (!(await this.spendOk(room, settings, tmid, author))) return;
    if (mentioned) await chat.react(msg.id, ":eyes:").catch(() => undefined);

    const replies = await chat.threadReplies(tmid, this.core.config.sessions.threadContextMessages + 1);
    const rootMsg = await chat.getMessage(tmid);
    const context = (rootMsg ? [rootMsg] : []).concat(replies).filter((m) => m.id !== msg.id && !m.type);
    const s = await sessions.start({
      kind: "thread",
      room,
      threadId: tmid,
      createdBy: author.username,
      origin: mentioned ? "mention" : "thread_reply",
      title: state.title,
      fast: state.fast,
    });
    const text = [`Thread in ${room.label} so far, oldest first:`]
      .concat(context.map((m) => transcriptLine(m, chat.bot.id)))
      .concat(["", mentioned ? "New message (you were tagged):" : "New reply in a thread you were part of:", speakerText(msg)])
      .join("\n");
    await sessions.deliver(s, { text, files: await downloadFiles(chat, msg, log), author: author.username });
  }

  // ------------------------------------------------------------------ top level

  private async onTopLevel(msg: ChatMessage, room: RoomInfo, settings: EffectiveSettings, author: Actor, mentioned: boolean): Promise<void> {
    const { store, chat, config, log } = this.core;
    if (room.type === "d" && !room.isGroupDm) {
      if (!(await this.allowed(author, room, true))) return;
      if (!(await this.spendOk(room, settings, null, author))) return;
      await this.toDm(room, author, speakerText(msg), await downloadFiles(chat, msg, log), msg.id);
      return;
    }

    const channel = await store.channel(room.id);
    const participation = (channel.participation as Participation | null) || settings.participation;
    const routerRoom = (room.type === "c" || room.type === "p") && config.sessions.channelSessions;

    if (mentioned) {
      if (!(await this.allowed(author, room, true))) return;
      if (!(await this.spendOk(room, settings, msg.id, author))) return;
      await chat.react(msg.id, ":eyes:").catch(() => undefined);
      await store.updateChannel(room.id, { lastMentionAt: Date.now(), messagesSincePost: 0 });
      if (routerRoom && participation !== "thread_per_message") {
        await this.toChannelSession(room, msg, author, true);
      } else {
        await this.startThread(msg, room, author, "mention");
      }
      return;
    }

    if (msg.isBot) return;
    await store.updateChannel(room.id, { messagesSincePost: channel.messagesSincePost + 1 });
    if (participation === "thread_per_message") {
      if (!(await this.allowed(author, room, false))) return;
      if (!(await checkSpend(config, store, room.id, settings)).ok) return;
      await this.startThread(msg, room, author, "thread_per_message");
      return;
    }
    if (!routerRoom || participation === "mention_only") return;
    if (participation === "auto" && (await this.dormant(room.id))) return;
    if (!(await canUse(config, chat, author)).ok) return;
    await this.queueAmbient(room, msg);
  }

  /** A DM with Claude is one long-running session. */
  async toDm(room: RoomInfo, author: Actor, text: string, files: InboundFile[], excludeId?: string): Promise<void> {
    const { sessions, chat } = this.core;
    const { session, created } = await sessions.ensure({
      kind: "dm",
      room,
      threadId: null,
      createdBy: author.username,
      origin: "dm",
      fast: await this.threadFast(room.id, null),
    });
    let body = text;
    if (created) {
      const recent = (await chat.history(room.id, { limit: 11 })).filter((m) => m.id !== excludeId && !m.type && !m.threadId).slice(-10);
      if (recent.length) {
        body = ["Earlier in this DM, oldest first:"]
          .concat(recent.map((m) => transcriptLine(m, chat.bot.id)))
          .concat(["", "New message:", text])
          .join("\n");
      }
    }
    await sessions.deliver(session, { text: body, files, author: author.username });
  }

  /** In auto mode Claude stops reading a channel that hasn't involved it for a while. */
  private async dormant(roomId: string): Promise<boolean> {
    const c = await this.core.store.channel(roomId);
    const a = this.core.config.ambient;
    const last = Math.max(c.lastMentionAt || 0, c.lastPostAt || 0);
    return c.messagesSincePost >= a.stopAfterMessages || last === 0 || Date.now() - last > a.stopAfterDays * 86400000;
  }

  private async startThread(msg: ChatMessage, room: RoomInfo, author: Actor, origin: string): Promise<void> {
    const { sessions, chat, log } = this.core;
    const s = await sessions.start({ kind: "thread", room, threadId: msg.id, createdBy: author.username, origin, fast: await this.threadFast(room.id, msg.id) });
    await sessions.deliver(s, { text: speakerText(msg), files: await downloadFiles(chat, msg, log), author: author.username });
  }

  /**
   * Start (or continue) work in the thread under a message on someone's behalf: the
   * "Ask Claude" message action and `/claude <request>` use this.
   */
  async startTask(opts: { room: RoomInfo; rootId: string; author: Actor; request: string; about?: ChatMessage; origin: string }): Promise<void> {
    const { sessions, chat, log, config } = this.core;
    const existing = await sessions.active("thread", opts.room.id, opts.rootId);
    const lines: string[] = [];
    let files: InboundFile[] = [];
    if (opts.about) {
      lines.push(`About this message from @${opts.about.author.username} (id ${opts.about.id}):`, transcriptLine(opts.about, chat.bot.id), "");
      files = await downloadFiles(chat, opts.about, log);
    }
    lines.push(`Request from @${opts.author.username}: ${opts.request}`);
    if (existing) {
      await sessions.deliver(existing, { text: lines.join("\n"), files, author: opts.author.username });
      return;
    }
    const context: string[] = [];
    const replies = await chat.threadReplies(opts.rootId, config.sessions.threadContextMessages);
    if (replies.length) {
      const root = await chat.getMessage(opts.rootId);
      context.push(`Thread in ${opts.room.label} so far, oldest first:`);
      for (const m of (root ? [root] : []).concat(replies)) if (!m.type) context.push(transcriptLine(m, chat.bot.id));
      context.push("");
    }
    const s = await sessions.start({
      kind: "thread",
      room: opts.room,
      threadId: opts.rootId,
      createdBy: opts.author.username,
      origin: opts.origin,
      fast: await this.threadFast(opts.room.id, opts.rootId),
    });
    await sessions.deliver(s, { text: context.concat(lines).join("\n"), files, author: opts.author.username });
  }

  /**
   * `/claude <request>`: in a thread, the request goes to that thread's work; in a 1:1 DM
   * to the DM session; elsewhere Claude posts the request and works in the thread under it.
   * Returns a reason when the request can't be taken.
   */
  async slashRequest(room: RoomInfo, author: Actor, threadId: string | null, request: string): Promise<string | undefined> {
    const { chat, sessions, config, store } = this.core;
    if (!request.trim()) return "Say what Claude should do, e.g. `/claude summarize this channel's last day`.";
    if (room.type === "l") return "Claude doesn't work in livechat rooms.";
    if (!(await chat.isMember(room.id))) return `Claude is not a member of ${room.label}. Add @${chat.bot.username} to the room first.`;
    if (!(await canUse(config, chat, author)).ok) return "You don't have access to Claude on this server.";
    const settings = sessions.settingsFor(room);
    if (!settings.enabled) return `Claude is not enabled in ${room.label}.`;
    const spend = await checkSpend(config, store, room.id, settings);
    if (!spend.ok) return spend.reason;
    return withLock(`room:${room.id}`, async () => {
      try {
        if (room.type === "d" && !room.isGroupDm && !threadId) {
          await this.toDm(room, author, `@${author.username}: ${request}`, []);
          return undefined;
        }
        let rootId = threadId;
        if (!rootId) rootId = await chat.post(room.id, `@${author.username} asked ${chat.bot.displayName}: ${request}`);
        await this.startTask({ room, rootId, author, request, origin: "slash" });
        return undefined;
      } catch (err) {
        const problem = startProblem(err);
        if (!problem) throw err;
        this.core.log.error("could not start a /claude request", String(err));
        return `:warning: ${problem}`;
      }
    });
  }

  private async toChannelSession(room: RoomInfo, msg: ChatMessage, author: Actor, mentioned: boolean, batch: ChatMessage[] = []): Promise<void> {
    const { sessions, store, chat } = this.core;
    const pending = await store.get<AmbientBuffer>(`amb:${room.id}`);
    if (pending) {
      await store.del(`amb:${room.id}`);
      batch = pending.messages.map(reviveMessage).concat(batch);
    }
    batch = batch.filter((b) => b.id !== msg.id || !mentioned);
    const { session, created } = await sessions.ensure({ kind: "channel", room, threadId: null, createdBy: author.username, origin: mentioned ? "mention" : "ambient" });
    const parts: string[] = [];
    if (created) {
      const recent = (await chat.history(room.id, { limit: 21 }))
        .filter((m) => !m.type && !m.threadId && m.id !== msg.id && !batch.some((b) => b.id === m.id))
        .slice(-20);
      if (recent.length) {
        parts.push(`Recent top-level messages in ${room.label}, oldest first (for context; already handled):`);
        for (const m of recent) parts.push(transcriptLine(m, chat.bot.id));
        parts.push("");
      }
    }
    const working = await store.activeThreadSessionsInRoom(room.id);
    if (working.length) {
      parts.push("Active working threads:");
      for (const w of working) parts.push(`- thread ${w.threadId}: ${w.title || "untitled"}${w.createdBy ? ` (for @${w.createdBy})` : ""}`);
      parts.push("");
    }
    for (const b of batch) parts.push(channelHeader(b, room.label, false), speakerText(b).replace(/^@\S+: /, ""), "");
    if (mentioned) parts.push(channelHeader(msg, room.label, true), speakerText(msg).replace(/^@\S+: /, ""));
    else parts.push("These messages did not tag you. Reply only if your instructions say so or it clearly helps; otherwise answer exactly NO_REPLY.");
    await sessions.deliver(session, { text: parts.join("\n"), mentionIds: mentioned ? [msg.id] : [], author: author.username });
  }

  private async queueAmbient(room: RoomInfo, msg: ChatMessage): Promise<void> {
    const { store, scheduler, config } = this.core;
    const key = `amb:${room.id}`;
    const buf = await store.get<AmbientBuffer>(key);
    const next: AmbientBuffer = buf || { roomId: room.id, messages: [] };
    next.messages = next.messages.concat([msg]).slice(-50);
    await store.put(key, next);
    if (!buf) await scheduler.flushAmbientLater(room.id, config.ambient.debounceSeconds * 1000);
  }

  /** Hand the buffered untagged messages of a channel to its channel session (scheduled job). */
  flushAmbient(roomId: string): Promise<void> {
    return withLock(`room:${roomId}`, async () => {
      const { store, chat } = this.core;
      const buf = await store.get<AmbientBuffer>(`amb:${roomId}`);
      if (!buf || !buf.messages.length) {
        await store.del(`amb:${roomId}`);
        return;
      }
      const room = await chat.room(roomId);
      if (!room) {
        await store.del(`amb:${roomId}`);
        return;
      }
      const last = reviveMessage(buf.messages[buf.messages.length - 1]);
      await this.toChannelSession(room, last, { id: last.author.id, username: last.author.username }, false);
    });
  }

  // ------------------------------------------------------------------ edits, reactions, joins

  private async handleEdit(msg: ChatMessage): Promise<void> {
    const { sessions, chat } = this.core;
    if (msg.author.id === chat.bot.id || msg.type || !msg.editedAt) return;
    // Only fresh edits: other updates (reactions, thread counters) leave editedAt alone.
    if (Date.now() - msg.editedAt.getTime() > 60000) return;
    let s: SessionRecord | undefined;
    if (msg.threadId) s = await sessions.active("thread", msg.roomId, msg.threadId);
    if (!s) s = await sessions.active("thread", msg.roomId, msg.id);
    if (!s) {
      const room = await chat.room(msg.roomId);
      if (room && room.type === "d" && !room.isGroupDm) s = await sessions.active("dm", msg.roomId, null);
    }
    if (!s) return;
    await sessions.deliver(s, { text: `Note: @${msg.author.username} edited their message (id ${msg.id}). It now reads: ${msg.text}`, note: true });
  }

  private async onStopReaction(msg: ChatMessage, username: string): Promise<void> {
    const { store, sessions, log } = this.core;
    let s: SessionRecord | undefined;
    const posted = await store.posted(msg.id);
    if (posted) s = await store.session(posted.sessionId);
    if (!s && msg.threadId) s = await sessions.active("thread", msg.roomId, msg.threadId);
    if (!s) s = await sessions.active("thread", msg.roomId, msg.id);
    if (!s || s.status !== "active") return;
    log.info("stop reaction", s.id, username);
    await store.audit({ roomId: msg.roomId, threadId: s.threadId, sessionId: s.id, actor: username, action: "stop.reaction" });
    await sessions.stop(s, username);
  }

  private async onJoined(rid: string): Promise<void> {
    const { chat, store, config } = this.core;
    const room = await chat.room(rid);
    if (!room || (room.type !== "c" && room.type !== "p")) return;
    if (config.intro === "off" || (await store.channel(rid)).introPosted) return;
    await store.updateChannel(rid, { introPosted: true, lastPostAt: Date.now() });
    let text = intro(chat.bot.displayName, chat.bot.username);
    if (config.intro === "detailed") text += `\n\n${await this.core.tools.describeAccess(room)}`;
    await chat.post(rid, text);
    await store.audit({ roomId: rid, action: "intro" });
  }
}
