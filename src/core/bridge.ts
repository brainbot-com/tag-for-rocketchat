import type { RcMessage, RcSubscription } from "../rocketchat/types.js";
import type { SessionRecord } from "../store/db.js";
import type { EffectiveSettings, Participation } from "../config.js";
import type { Core } from "./context.js";
import type { RoomInfo } from "./chat.js";
import { canUse, checkSpend, type Actor } from "./access.js";
import { CommandRunner, parseCommand } from "./commands.js";
import { channelHeader, downloadFiles, isMention, speakerText } from "./inbound.js";
import { intro } from "./prompts.js";
import { transcriptLine } from "./format.js";
import { log } from "../log.js";

const STOP_EMOJI = [":octagonal_sign:", ":stop_sign:", ":stop_button:"];
const SEEN_MAX = 5000;

interface Seen {
  edit: string;
  stoppers: string;
}

/** Turns Rocket.Chat events into session work: the Claude Tag routing rules live here. */
export class Bridge {
  private seen = new Map<string, Seen>();
  private roomChains = new Map<string, Promise<void>>();
  private ambient = new Map<string, { msgs: RcMessage[]; timer: NodeJS.Timeout }>();
  private deniedNotified = new Map<string, number>();
  private readonly commands: CommandRunner;
  private readonly startedAt = Date.now();

  constructor(private readonly core: Core) {
    this.commands = new CommandRunner(core);
  }

  // ------------------------------------------------------------------ entry points

  onMessage(msg: RcMessage): void {
    if (!msg?._id || !msg.rid) return;
    this.serial(msg.rid, () => this.handleMessage(msg));
  }

  onDeleted(ev: { rid: string; _id: string }): void {
    this.serial(ev.rid, () => this.closeDeletedThread(ev.rid, ev._id));
  }

  private async closeDeletedThread(rid: string, msgId: string): Promise<void> {
    const s = this.core.sessions.active("thread", rid, msgId);
    if (!s) return;
    log.info("thread root deleted, closing session", { session: s.id });
    await this.core.sessions.close(s, "thread root deleted", { archive: true });
  }

  onSubscription(action: string, sub: RcSubscription): void {
    const { chat } = this.core;
    if (!sub?.rid) return;
    if (action === "removed") {
      chat.memberRooms.delete(sub.rid);
      chat.forgetRoom(sub.rid);
      return;
    }
    const isNew = !chat.memberRooms.has(sub.rid);
    chat.memberRooms.add(sub.rid);
    if (isNew && action === "inserted") this.serial(sub.rid, () => this.onJoined(sub.rid));
  }

  private serial(rid: string, fn: () => Promise<void>): void {
    const prev = this.roomChains.get(rid) ?? Promise.resolve();
    const next = prev
      .then(fn)
      .catch((err) => log.error("inbound handling failed", { rid, err: String((err as Error)?.stack ?? err) }))
      .finally(() => {
        if (this.roomChains.get(rid) === next) this.roomChains.delete(rid);
      });
    this.roomChains.set(rid, next);
  }

  /** Wait for queued inbound work (tests). */
  async idle(): Promise<void> {
    while (this.roomChains.size) await Promise.all([...this.roomChains.values()]);
  }

  // ------------------------------------------------------------------ dispatch

  private remember(id: string, value: Seen): void {
    this.seen.delete(id);
    this.seen.set(id, value);
    if (this.seen.size > SEEN_MAX) this.seen.delete(this.seen.keys().next().value!);
  }

  private stoppersOf(msg: RcMessage): string[] {
    const out: string[] = [];
    for (const e of STOP_EMOJI) out.push(...(msg.reactions?.[e]?.usernames ?? []));
    return [...new Set(out)].sort();
  }

  private async handleMessage(msg: RcMessage): Promise<void> {
    const { chat } = this.core;
    if (msg.t) {
      // Rocket.Chat keeps a deleted thread root that has replies as a "message removed" stub.
      if (msg.t === "rm") return this.closeDeletedThread(msg.rid, msg._id);
      if ((msg.t === "au" || msg.t === "uj") && (msg.msg === chat.botUsername || (msg.t === "uj" && msg.u?._id === chat.botUserId))) {
        await this.onJoined(msg.rid);
      }
      return;
    }
    const edit = msg.editedAt ? String(msg.editedAt) : "";
    const stoppers = this.stoppersOf(msg);
    const prev = this.seen.get(msg._id);
    if (prev) {
      this.remember(msg._id, { edit, stoppers: stoppers.join(",") });
      const before = new Set(prev.stoppers ? prev.stoppers.split(",") : []);
      const added = stoppers.filter((u) => !before.has(u) && u !== chat.botUsername);
      if (added.length) await this.onStopReaction(msg, added[0]);
      if (edit && edit !== prev.edit && msg.u._id !== chat.botUserId) await this.onEdit(msg);
      return;
    }
    this.remember(msg._id, { edit, stoppers: stoppers.join(",") });
    if (msg.u?._id === chat.botUserId) return;
    if (edit) return; // an edit of a message from before we were listening
    if (Date.parse(String(msg.ts)) < this.startedAt - 60_000) return;

    const room = await chat.room(msg.rid);
    if (!room) return;
    const settings = this.core.sessions.settingsFor(room);
    const author: Actor = { id: msg.u._id, username: msg.u.username, name: msg.u.name };
    const dm = room.type === "d" && !room.isGroupDm;
    const mentioned = !msg.bot && (dm || isMention(msg, chat.botUserId, chat.botUsername));

    if (room.type === "c" && !msg.bot) this.core.routines.onChannelMessage(msg, room);

    const threadSession = msg.tmid ? this.core.sessions.active("thread", room.id, msg.tmid) : undefined;
    const cmd = msg.bot ? null : parseCommand(msg.msg, chat.botUsername);
    if (cmd && (mentioned || dm || threadSession)) {
      if (!(await this.allowed(author, room, true))) return;
      await this.commands.run(cmd, { msg, room, author, threadSession });
      return;
    }

    if (!settings.enabled) {
      if (mentioned) await this.notifyDenied(author, `I'm not enabled in ${room.label}. A Rocket.Chat admin can turn me on for it.`);
      return;
    }

    if (msg.tmid) return this.onThreadReply(msg, room, settings, author, mentioned, threadSession);
    return this.onTopLevel(msg, room, settings, author, mentioned);
  }

  private async allowed(author: Actor, room: RoomInfo, tell: boolean): Promise<boolean> {
    const d = await canUse(this.core.config, this.core.chat, author);
    if (d.ok) return true;
    if (tell && d.reason !== "bot") {
      await this.notifyDenied(author, `Sorry, you don't have access to Claude on this server (${d.reason}). Ask a Rocket.Chat admin if you need it.`);
    }
    log.info("access denied", { user: author.username, room: room.label, reason: d.reason });
    return false;
  }

  private async notifyDenied(author: Actor, text: string): Promise<void> {
    const last = this.deniedNotified.get(author.username) ?? 0;
    if (Date.now() - last < 3_600_000) return;
    this.deniedNotified.set(author.username, Date.now());
    await this.core.chat.notifyUser(author.username, text).catch(() => undefined);
  }

  private async spendOk(room: RoomInfo, settings: EffectiveSettings, tmid: string | undefined): Promise<boolean> {
    const d = checkSpend(this.core.config, this.core.store, room.id, settings);
    if (d.ok) return true;
    await this.core.chat.post(room.id, `:money_with_wings: ${d.reason}`, { tmid }).catch(() => undefined);
    return false;
  }

  private threadFast(roomId: string, threadId: string | null): boolean {
    return this.core.store.thread(`${roomId}:${threadId ?? "dm"}`).fast;
  }

  // ------------------------------------------------------------------ threads

  private async onThreadReply(
    msg: RcMessage,
    room: RoomInfo,
    settings: EffectiveSettings,
    author: Actor,
    mentioned: boolean,
    session: SessionRecord | undefined,
  ): Promise<void> {
    const { store, sessions, chat } = this.core;
    const tmid = msg.tmid!;
    const state = store.thread(`${room.id}:${tmid}`);
    if (session) {
      if (state.muted && !mentioned) return;
      if (msg.bot || !(await this.allowed(author, room, mentioned))) return;
      await sessions.deliver(session, { text: speakerText(msg), files: await downloadFiles(chat, msg), author: author.username });
      return;
    }

    // A reply to something Claude cross-posted goes back to the conversation that sent it.
    const root = store.posted(tmid);
    if (root?.kind === "crosspost") {
      const origin = store.session(root.sessionId);
      if (origin?.status === "active" && !msg.bot) {
        const link = await chat.permalink(room.id, tmid);
        await sessions.deliver(origin, { text: `[Reply in ${room.label} to your cross-post (${link})] ${speakerText(msg)}`, author: author.username });
        return;
      }
    }

    const key = `th:${room.id}:${tmid}`;
    const wasHere = store.hasPostedInThread(room.id, tmid) || !!store.lastSessionForKey(key);
    if (msg.bot || !(mentioned || (wasHere && !state.muted))) return;
    if (!(await this.allowed(author, room, mentioned))) return;
    if (!(await this.spendOk(room, settings, tmid))) return;
    if (mentioned) await chat.react(msg._id, ":eyes:");

    const replies = await chat.rest.threadMessages(tmid, this.core.config.sessions.threadContextMessages + 1);
    const rootMsg = await chat.rest.getMessage(tmid);
    const context = [...(rootMsg ? [rootMsg] : []), ...replies].filter((m) => m._id !== msg._id && !m.t);
    const s = await sessions.start({
      kind: "thread",
      room,
      threadId: tmid,
      createdBy: author.username,
      origin: mentioned ? "mention" : "thread_reply",
      title: store.thread(`${room.id}:${tmid}`).title,
      fast: this.threadFast(room.id, tmid),
    });
    const text = [
      `Thread in ${room.label} so far, oldest first:`,
      ...context.map((m) => transcriptLine(m, chat.botUserId)),
      "",
      mentioned ? "New message (you were tagged):" : "New reply in a thread you were part of:",
      speakerText(msg),
    ].join("\n");
    await sessions.deliver(s, { text, files: await downloadFiles(chat, msg), author: author.username });
  }

  // ------------------------------------------------------------------ top level

  private async onTopLevel(msg: RcMessage, room: RoomInfo, settings: EffectiveSettings, author: Actor, mentioned: boolean): Promise<void> {
    const { store, sessions, chat, config } = this.core;
    if (room.type === "d" && !room.isGroupDm) {
      if (!(await this.allowed(author, room, true))) return;
      if (!(await this.spendOk(room, settings, undefined))) return;
      const { session, created } = await sessions.ensure({ kind: "dm", room, threadId: null, createdBy: author.username, origin: "dm", fast: this.threadFast(room.id, null) });
      let text = speakerText(msg);
      if (created) {
        const recent = (await chat.rest.history({ _id: room.id, t: room.type }, { count: 11 })).filter((m) => m._id !== msg._id && !m.t && !m.tmid).reverse();
        if (recent.length) text = [`Earlier in this DM, oldest first:`, ...recent.map((m) => transcriptLine(m, chat.botUserId)), "", "New message:", text].join("\n");
      }
      await sessions.deliver(session, { text, files: await downloadFiles(chat, msg), author: author.username });
      return;
    }

    const channel = store.channel(room.id);
    const participation = (channel.participation as Participation | null) ?? settings.participation;
    const routerRoom = (room.type === "c" || room.type === "p") && config.sessions.channelSessions;

    if (mentioned) {
      if (!(await this.allowed(author, room, true))) return;
      if (!(await this.spendOk(room, settings, msg._id))) return;
      await chat.react(msg._id, ":eyes:");
      store.updateChannel(room.id, { lastMentionAt: Date.now(), messagesSincePost: 0 });
      if (routerRoom && participation !== "thread_per_message") {
        await this.toChannelSession(room, msg, author, true);
      } else {
        await this.startThread(msg, room, author, "mention");
      }
      return;
    }

    if (msg.bot) return;
    store.updateChannel(room.id, { messagesSincePost: channel.messagesSincePost + 1 });
    if (participation === "thread_per_message") {
      if (!(await this.allowed(author, room, false))) return;
      if (!checkSpend(config, store, room.id, settings).ok) return;
      await this.startThread(msg, room, author, "thread_per_message");
      return;
    }
    if (!routerRoom || participation === "mention_only") return;
    if (participation === "auto" && this.dormant(room.id)) return;
    if (!(await canUse(config, chat, author)).ok) return;
    this.queueAmbient(room, msg);
  }

  /** In auto mode Claude stops reading a channel that hasn't involved it for a while. */
  private dormant(roomId: string): boolean {
    const c = this.core.store.channel(roomId);
    const a = this.core.config.ambient;
    const last = Math.max(c.lastMentionAt ?? 0, c.lastPostAt ?? 0);
    return c.messagesSincePost >= a.stopAfterMessages || (last > 0 && Date.now() - last > a.stopAfterDays * 86_400_000) || last === 0;
  }

  private async startThread(msg: RcMessage, room: RoomInfo, author: Actor, origin: string): Promise<void> {
    const { sessions, chat } = this.core;
    const s = await sessions.start({ kind: "thread", room, threadId: msg._id, createdBy: author.username, origin, fast: this.threadFast(room.id, msg._id) });
    await sessions.deliver(s, { text: speakerText(msg), files: await downloadFiles(chat, msg), author: author.username });
  }

  private async toChannelSession(room: RoomInfo, msg: RcMessage, author: Actor, mentioned: boolean, batch: RcMessage[] = []): Promise<void> {
    const { sessions, store, chat } = this.core;
    const pending = this.ambient.get(room.id);
    if (pending) {
      clearTimeout(pending.timer);
      this.ambient.delete(room.id);
      batch = [...pending.msgs, ...batch];
    }
    const { session, created } = await sessions.ensure({ kind: "channel", room, threadId: null, createdBy: author.username, origin: mentioned ? "mention" : "ambient" });
    const parts: string[] = [];
    if (created) {
      const recent = (await chat.rest.history({ _id: room.id, t: room.type }, { count: 21 }))
        .filter((m) => !m.t && !m.tmid && m._id !== msg._id && !batch.some((b) => b._id === m._id))
        .reverse();
      if (recent.length) parts.push(`Recent top-level messages in ${room.label}, oldest first (for context; already handled):`, ...recent.map((m) => transcriptLine(m, chat.botUserId)), "");
    }
    const working = store.activeThreadSessionsInRoom(room.id);
    if (working.length) {
      parts.push(
        "Active working threads:",
        ...working.map((w) => `- thread ${w.threadId}: ${w.title ?? "untitled"}${w.createdBy ? ` (for @${w.createdBy})` : ""}`),
        "",
      );
    }
    for (const b of batch) parts.push(channelHeader(b, room.label, false), speakerText(b).replace(/^@\S+: /, ""), "");
    if (mentioned) parts.push(channelHeader(msg, room.label, true), speakerText(msg).replace(/^@\S+: /, ""));
    else parts.push("These messages did not tag you. Reply only if your instructions say so or it clearly helps; otherwise answer exactly NO_REPLY.");
    await sessions.deliver(session, { text: parts.join("\n"), mentionIds: mentioned ? [msg._id] : [], author: author.username });
  }

  private queueAmbient(room: RoomInfo, msg: RcMessage): void {
    let buf = this.ambient.get(room.id);
    if (!buf) {
      buf = {
        msgs: [],
        timer: setTimeout(() => {
          const b = this.ambient.get(room.id);
          this.ambient.delete(room.id);
          if (!b?.msgs.length) return;
          const last = b.msgs[b.msgs.length - 1];
          this.serial(room.id, () => this.toChannelSession(room, last, { id: last.u._id, username: last.u.username }, false, b.msgs));
        }, this.core.config.ambient.debounceSeconds * 1000),
      };
      this.ambient.set(room.id, buf);
    }
    buf.msgs.push(msg);
  }

  // ------------------------------------------------------------------ edits, reactions, joins

  private async onEdit(msg: RcMessage): Promise<void> {
    const { sessions } = this.core;
    let s: SessionRecord | undefined;
    if (msg.tmid) s = sessions.active("thread", msg.rid, msg.tmid);
    if (!s) s = sessions.active("thread", msg.rid, msg._id);
    if (!s) {
      const room = await this.core.chat.room(msg.rid);
      if (room?.type === "d" && !room.isGroupDm) s = sessions.active("dm", msg.rid, null);
    }
    if (!s) return;
    await sessions.deliver(s, { text: `Note: @${msg.u.username} edited their message (id ${msg._id}). It now reads: ${msg.msg}`, note: true });
  }

  private async onStopReaction(msg: RcMessage, username: string): Promise<void> {
    const { store, sessions } = this.core;
    let s: SessionRecord | undefined;
    const posted = store.posted(msg._id);
    if (posted) s = store.session(posted.sessionId);
    if (!s && msg.tmid) s = sessions.active("thread", msg.rid, msg.tmid);
    if (!s) s = sessions.active("thread", msg.rid, msg._id);
    if (!s || s.status !== "active") return;
    log.info("stop reaction", { session: s.id, by: username });
    store.audit({ roomId: msg.rid, threadId: s.threadId, sessionId: s.id, actor: username, action: "stop.reaction" });
    await sessions.stop(s, username);
  }

  private async onJoined(rid: string): Promise<void> {
    const { chat, store, config } = this.core;
    chat.memberRooms.add(rid);
    chat.realtime?.watchRoom(rid);
    chat.forgetRoom(rid);
    const room = await chat.room(rid);
    if (!room || (room.type !== "c" && room.type !== "p")) return;
    if (config.intro === "off" || store.channel(rid).introPosted) return;
    store.updateChannel(rid, { introPosted: true, lastPostAt: Date.now() });
    let text = intro(chat.displayName).replaceAll("{bot}", chat.botUsername);
    if (config.intro === "detailed") text += `\n\n${await this.core.tools.describeAccess(room)}`;
    await chat.post(rid, text);
    store.audit({ roomId: rid, action: "intro" });
  }
}
