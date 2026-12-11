import type { IModify, IRead } from "@rocket.chat/apps-engine/definition/accessors";
import type { IMessage } from "@rocket.chat/apps-engine/definition/messages";
import { RoomType, type IRoom } from "@rocket.chat/apps-engine/definition/rooms";
import type { IUser } from "@rocket.chat/apps-engine/definition/users";
import type { Block, Chat, ChatFile, ChatMessage, ChatUser, Log, PostOptions, RoomInfo, View } from "../ports";
import { splitMessage } from "../core/format";
import { fromMessage, fromRawMessage, fromRoom, fromUser } from "./convert";

const ROOM_TTL = 5 * 60000;
const MEMBER_TTL = 60000;

/** Caches shared by every call into the app process. */
const cache = {
  rooms: {} as { [id: string]: { raw: IRoom; info: RoomInfo; at: number } },
  members: null as { ids: string[]; at: number; botId: string } | null,
  typingStops: {} as { [roomId: string]: () => Promise<void> },
};

export function clearChatCaches(): void {
  cache.rooms = {};
  cache.members = null;
}

/** Add the app ID to blocks and interactive elements so Rocket.Chat routes clicks back to the app. */
export function withAppId(blocks: Block[], appId: string): Block[] {
  const fix = (el: any): any => {
    if (!el || typeof el !== "object") return el;
    const out: any = { ...el };
    if (out.type === "button" || out.type === "static_select" || out.type === "overflow" || out.type === "plain_text_input" || out.type === "multi_static_select") out.appId = appId;
    if (Array.isArray(out.elements)) out.elements = out.elements.map(fix);
    if (out.accessory) out.accessory = fix(out.accessory);
    if (out.element) out.element = fix(out.element);
    return out;
  };
  return blocks.map((b, i) => {
    const out = fix(b);
    out.appId = appId;
    if (!out.blockId) out.blockId = `b${i}`;
    return out;
  });
}

function viewParam(view: View, appId: string): any {
  const out: any = { id: view.id, title: view.title, blocks: withAppId(view.blocks, appId) };
  if (view.submit) out.submit = { ...view.submit, appId, blockId: "submit" };
  if (view.close) out.close = { ...view.close, appId, blockId: "close" };
  return out;
}

/** Chat over the Apps-Engine accessors of one call. */
export class RcChat implements Chat {
  readonly bot: { id: string; username: string; displayName: string };

  constructor(
    private readonly appId: string,
    private readonly read: IRead,
    private readonly modify: IModify | undefined,
    private readonly botUser: IUser,
    private readonly opts: { displayName: string; useAliases: boolean },
    private readonly log: Log,
  ) {
    this.bot = { id: botUser.id, username: botUser.username, displayName: opts.displayName || botUser.name || "Claude" };
  }

  private get mod(): IModify {
    if (!this.modify) throw new Error("This call cannot change anything in Rocket.Chat.");
    return this.modify;
  }

  async siteUrl(): Promise<string> {
    const v = await this.read.getEnvironmentReader().getServerSettings().getValueById("Site_Url");
    return String(v || "").replace(/\/+$/, "");
  }

  private async rawRoom(id: string): Promise<IRoom | undefined> {
    const hit = cache.rooms[id];
    if (hit && Date.now() - hit.at < ROOM_TTL) return hit.raw;
    const raw = await this.read.getRoomReader().getById(id);
    if (!raw) return undefined;
    cache.rooms[id] = { raw, info: fromRoom(raw, this.bot.username), at: Date.now() };
    return raw;
  }

  async room(id: string): Promise<RoomInfo | undefined> {
    const raw = await this.rawRoom(id);
    return raw ? cache.rooms[id].info : undefined;
  }

  async roomByRef(ref: string): Promise<RoomInfo | undefined> {
    const clean = ref.trim().replace(/^#/, "");
    if (!clean) return undefined;
    const byName = await this.read.getRoomReader().getByName(clean).catch(() => undefined);
    if (byName) {
      cache.rooms[byName.id] = { raw: byName, info: fromRoom(byName, this.bot.username), at: Date.now() };
      return cache.rooms[byName.id].info;
    }
    return this.room(clean).catch(() => undefined);
  }

  forgetRoom(id: string): void {
    delete cache.rooms[id];
    cache.members = null;
  }

  async memberRoomIds(): Promise<string[]> {
    const m = cache.members;
    if (m && m.botId === this.bot.id && Date.now() - m.at < MEMBER_TTL) return m.ids;
    const ids = await this.read.getUserReader().getUserRoomIds(this.bot.id);
    cache.members = { ids: ids || [], at: Date.now(), botId: this.bot.id };
    return cache.members.ids;
  }

  async isMember(roomId: string): Promise<boolean> {
    return (await this.memberRoomIds()).indexOf(roomId) >= 0;
  }

  async user(q: { id?: string; username?: string }): Promise<ChatUser | undefined> {
    const reader = this.read.getUserReader();
    const u = q.id ? await reader.getById(q.id).catch(() => undefined) : q.username ? await reader.getByUsername(q.username).catch(() => undefined) : undefined;
    return u ? fromUser(u) : undefined;
  }

  private async rawUser(id: string): Promise<IUser | undefined> {
    return this.read.getUserReader().getById(id).catch(() => undefined);
  }

  async getMessage(id: string): Promise<ChatMessage | undefined> {
    const m = await this.read.getMessageReader().getById(id).catch(() => undefined);
    return m ? fromMessage(m) : undefined;
  }

  async history(roomId: string, opts: { limit: number; before?: Date; after?: Date; includeThreads?: boolean }): Promise<ChatMessage[]> {
    const out: ChatMessage[] = [];
    const before = opts.before ? opts.before.getTime() : Infinity;
    const after = opts.after ? opts.after.getTime() : -Infinity;
    const reader = this.read.getRoomReader();
    for (let page = 0; page < 10 && out.length < opts.limit; page++) {
      const raw = await reader.getMessages(roomId, { limit: 100, skip: page * 100, sort: { createdAt: "desc" }, showThreadMessages: !!opts.includeThreads });
      if (!raw || !raw.length) break;
      let done = false;
      for (const r of raw) {
        const m = fromRawMessage(r);
        const t = m.ts.getTime();
        if (t >= before) continue;
        if (t <= after) {
          done = true;
          break;
        }
        out.push(m);
        if (out.length >= opts.limit) break;
      }
      if (done || raw.length < 100) break;
    }
    return out.reverse();
  }

  async threadReplies(threadId: string, limit: number): Promise<ChatMessage[]> {
    const msgs = (await this.read.getThreadReader().getThreadById(threadId).catch(() => undefined)) || [];
    const seen: { [id: string]: true } = {};
    const out: ChatMessage[] = [];
    for (const m of msgs) {
      const c = fromMessage(m);
      if (c.id === threadId || seen[c.id]) continue;
      seen[c.id] = true;
      out.push(c);
    }
    out.sort((a, b) => a.ts.getTime() - b.ts.getTime());
    return out.slice(-limit);
  }

  private alias(taskTitle?: string | null): string | undefined {
    if (!this.opts.useAliases) return undefined;
    if (taskTitle) return `${this.bot.displayName} [${taskTitle}]`.slice(0, 80);
    return this.bot.displayName !== this.botUser.name ? this.bot.displayName : undefined;
  }

  async post(roomId: string, text: string, opts: PostOptions = {}): Promise<string> {
    const room = await this.rawRoom(roomId);
    if (!room) throw new Error(`Room ${roomId} not found`);
    const parts = splitMessage(text || " ");
    let last = "";
    for (let i = 0; i < parts.length; i++) {
      const isLast = i === parts.length - 1;
      const build = (alias: string | undefined) => {
        const b = this.mod.getCreator().startMessage().setRoom(room).setSender(this.botUser).setText(parts[i]).setGroupable(false);
        if (opts.threadId) b.setThreadId(opts.threadId);
        if (alias) b.setUsernameAlias(alias);
        if (isLast && opts.blocks && opts.blocks.length) b.setBlocks(withAppId(opts.blocks, this.appId) as any);
        return b;
      };
      const alias = this.alias(opts.taskTitle);
      try {
        last = await this.mod.getCreator().finish(build(alias));
      } catch (err) {
        if (!alias) throw err;
        // Posting under an alias needs the message-impersonate permission.
        this.log.debug("alias refused, posting without it", String(err));
        last = await this.mod.getCreator().finish(build(undefined));
      }
    }
    return last;
  }

  async update(roomId: string, messageId: string, text: string, blocks?: Block[]): Promise<void> {
    const b = await this.mod.getUpdater().message(messageId, this.botUser);
    b.setEditor(this.botUser).setText(text);
    if (blocks !== undefined) b.setBlocks(withAppId(blocks, this.appId) as any);
    await this.mod.getUpdater().finish(b);
  }

  async react(messageId: string, emoji: string, on = true): Promise<void> {
    const name = `:${emoji.replace(/:/g, "")}:` as `:${string}:`;
    const updater = this.mod.getUpdater().getMessageUpdater();
    if (on) await updater.addReaction(messageId, this.bot.id, name);
    else await updater.removeReaction(messageId, this.bot.id, name);
  }

  async ephemeral(userId: string, roomId: string, text: string, opts: { threadId?: string | null; blocks?: Block[] } = {}): Promise<void> {
    const user = await this.rawUser(userId);
    const room = await this.rawRoom(roomId);
    if (!user || !room) return;
    const notifier = this.mod.getNotifier();
    const b = notifier.getMessageBuilder().setRoom(room).setSender(this.botUser).setText(text).setGroupable(false);
    if (opts.threadId) b.setThreadId(opts.threadId);
    if (opts.blocks && opts.blocks.length) b.setBlocks(withAppId(opts.blocks, this.appId) as any);
    await notifier.notifyUser(user, b.getMessage());
  }

  async dm(username: string, text: string): Promise<void> {
    let room = await this.read
      .getRoomReader()
      .getDirectByUsernames([this.bot.username, username])
      .catch(() => undefined);
    if (!room) {
      const b = this.mod.getCreator().startRoom().setType(RoomType.DIRECT_MESSAGE).setCreator(this.botUser).setMembersToBeAddedByUsernames([this.bot.username, username]);
      const id = await this.mod.getCreator().finish(b);
      room = await this.read.getRoomReader().getById(id);
    }
    if (room) await this.post(room.id, text);
  }

  async typing(roomId: string, on: boolean): Promise<void> {
    const prev = cache.typingStops[roomId];
    if (!on) {
      delete cache.typingStops[roomId];
      if (prev) await prev().catch(() => undefined);
      return;
    }
    if (!this.modify) return;
    cache.typingStops[roomId] = await this.modify.getNotifier().typing({ id: roomId, username: this.bot.username });
  }

  async download(file: ChatFile): Promise<{ data: Buffer; name: string; mime: string } | undefined> {
    const reader = this.read.getUploadReader();
    const meta = await reader.getById(file.id).catch(() => undefined);
    const data = await reader.getBufferById(file.id);
    if (!data) return undefined;
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as unknown as Uint8Array);
    return { data: buf, name: (meta && meta.name) || file.name, mime: (meta && meta.type) || file.type || "application/octet-stream" };
  }

  /**
   * Rocket.Chat's upload API always posts at the top level. For a thread, repost the
   * uploaded file inside the thread and remove the top-level copy; if that fails, leave
   * the top-level file and point to it from the thread.
   */
  async upload(roomId: string, threadId: string | null, data: Buffer, filename: string): Promise<void> {
    const room = await this.rawRoom(roomId);
    if (!room) throw new Error(`Room ${roomId} not found`);
    const upload = await this.mod.getCreator().getUploadCreator().uploadBuffer(data, { filename, room, user: this.botUser });
    if (!threadId) return;
    let topId: string | undefined;
    try {
      const recent = await this.read.getRoomReader().getMessages(roomId, { limit: 25, skip: 0, sort: { createdAt: "desc" }, showThreadMessages: false });
      const top = recent.filter((m) => {
        const any = m as any;
        const files: any[] = Array.isArray(any.files) ? any.files : m.file ? [m.file] : [];
        return files.some((f) => f && f._id === upload.id);
      })[0];
      if (!top) throw new Error("file message not found");
      topId = top.id;
      const any = top as any;
      const b = this.mod.getCreator().startMessage().setRoom(room).setSender(this.botUser).setThreadId(threadId).setGroupable(false);
      if (top.attachments && top.attachments.length) b.setAttachments(top.attachments);
      const msg = b.getMessage() as any;
      msg._unmappedProperties_ = { file: top.file, files: Array.isArray(any.files) ? any.files : top.file ? [top.file] : [] };
      await this.mod.getCreator().finish(b);
      await this.mod.getDeleter().deleteMessage({ id: top.id, room, sender: this.botUser } as IMessage, this.botUser);
    } catch (err) {
      this.log.warn("moving the file into the thread failed; it stays in the channel", filename, String(err));
      const link = topId ? ` (${await this.permalink(roomId, topId)})` : "";
      await this.post(roomId, `:paperclip: I attached *${filename}* in the channel${link}.`, { threadId }).catch(() => undefined);
    }
  }

  async permalink(roomId: string, messageId: string): Promise<string> {
    const site = await this.siteUrl();
    const room = await this.rawRoom(roomId);
    if (!room) return `${site}/home`;
    const t = room.type as string;
    const seg = t === "c" ? `channel/${room.slugifiedName}` : t === "p" ? `group/${room.slugifiedName}` : t === "d" ? `direct/${room.id}` : `live/${room.id}`;
    return `${site}/${seg}?msg=${messageId}`;
  }

  async openView(triggerId: string, userId: string, kind: "modal" | "contextualBar", view: View): Promise<void> {
    const user = await this.rawUser(userId);
    if (!user) return;
    const ui = this.mod.getUiController();
    const param = viewParam(view, this.appId);
    if (kind === "modal") await ui.openModalView(param, { triggerId }, user);
    else await ui.openContextualBarView(param, { triggerId }, user);
  }
}

export { viewParam };
