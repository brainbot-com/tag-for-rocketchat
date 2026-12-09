import type { RcAttachment, RcMessage, RcRoom, RcSubscription, RcUser } from "../../src/rocketchat/types.js";
import type { RocketChatRest, SendOptions } from "../../src/rocketchat/rest.js";

/** In-memory stand-in for the Rocket.Chat REST API, enough for the bridge's calls. */
export class FakeRc {
  readonly baseUrl = "http://rc.test";
  readonly rooms = new Map<string, RcRoom>();
  readonly users = new Map<string, RcUser>();
  readonly messages: RcMessage[] = [];
  readonly uploads: { rid: string; filename: string; tmid?: string; size: number }[] = [];
  readonly botRooms = new Set<string>();
  private n = 0;
  private clock = Date.now();

  constructor(
    readonly bot: RcUser = { _id: "BOTID", username: "claude", roles: ["bot"], type: "bot" },
  ) {
    this.users.set(bot._id, bot);
  }

  private ts(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  addUser(u: RcUser): RcUser {
    this.users.set(u._id, u);
    return u;
  }

  addRoom(room: RcRoom, botMember = true): RcRoom {
    this.rooms.set(room._id, room);
    if (botMember) this.botRooms.add(room._id);
    return room;
  }

  /** A person posts; returns the message for the test to hand to the bridge. */
  say(rid: string, user: RcUser, text: string, opts: { tmid?: string; files?: { _id: string; name: string; type: string; size: number }[] } = {}): RcMessage {
    const mentions = [...text.matchAll(/@([\w.-]+)/g)]
      .map((m) => [...this.users.values()].find((u) => u.username === m[1]))
      .filter((u): u is RcUser => !!u)
      .map((u) => ({ _id: u._id, username: u.username }));
    const msg: RcMessage = {
      _id: `m${++this.n}`,
      rid,
      msg: text,
      ts: this.ts(),
      u: { _id: user._id, username: user.username, name: user.name },
      ...(opts.tmid ? { tmid: opts.tmid } : {}),
      ...(mentions.length ? { mentions } : {}),
      ...(opts.files ? { files: opts.files, file: opts.files[0] } : {}),
    };
    this.messages.push(msg);
    return msg;
  }

  byBot(): RcMessage[] {
    return this.messages.filter((m) => m.u._id === this.bot._id);
  }

  inThread(tmid: string): RcMessage[] {
    return this.messages.filter((m) => m.tmid === tmid);
  }

  asRest(): RocketChatRest {
    return this as unknown as RocketChatRest;
  }

  // ---- REST surface used by the bridge ------------------------------------

  async sendMessage(rid: string, text: string, opts: SendOptions = {}): Promise<RcMessage> {
    const msg: RcMessage = {
      _id: `m${++this.n}`,
      rid,
      msg: text,
      ts: this.ts(),
      u: { _id: this.bot._id, username: this.bot.username },
      ...(opts.tmid ? { tmid: opts.tmid } : {}),
      ...(opts.attachments ? { attachments: opts.attachments as RcAttachment[] } : {}),
      ...(opts.alias ? { alias: opts.alias } : {}),
    };
    this.messages.push(msg);
    return msg;
  }

  async updateMessage(_rid: string, msgId: string, text: string): Promise<void> {
    const m = this.messages.find((x) => x._id === msgId);
    if (!m) throw new Error(`no message ${msgId}`);
    m.msg = text;
    m.editedAt = this.ts();
  }

  async deleteMessage(_rid: string, msgId: string): Promise<void> {
    const i = this.messages.findIndex((x) => x._id === msgId);
    if (i >= 0) this.messages.splice(i, 1);
  }

  async react(msgId: string, emoji: string, on = true): Promise<void> {
    const m = this.messages.find((x) => x._id === msgId);
    if (!m) return;
    m.reactions ??= {};
    const r = (m.reactions[emoji] ??= { usernames: [] });
    if (on && !r.usernames.includes(this.bot.username)) r.usernames.push(this.bot.username);
    if (!on) r.usernames = r.usernames.filter((u) => u !== this.bot.username);
  }

  async getMessage(id: string): Promise<RcMessage | undefined> {
    return this.messages.find((m) => m._id === id);
  }

  async threadMessages(tmid: string, count = 50): Promise<RcMessage[]> {
    return this.messages.filter((m) => m.tmid === tmid).slice(-count);
  }

  async history(room: Pick<RcRoom, "_id">, opts: { count?: number } = {}): Promise<RcMessage[]> {
    return this.messages
      .filter((m) => m.rid === room._id)
      .reverse()
      .slice(0, opts.count ?? 20);
  }

  async search(roomId: string, text: string, count = 20): Promise<RcMessage[]> {
    return this.messages.filter((m) => m.rid === roomId && m.msg.includes(text)).slice(0, count);
  }

  async roomInfo(id: string): Promise<RcRoom | undefined> {
    return this.rooms.get(id);
  }

  async roomByName(name: string): Promise<RcRoom | undefined> {
    return [...this.rooms.values()].find((r) => r.name === name);
  }

  async subscriptions(): Promise<RcSubscription[]> {
    return [...this.botRooms].map((rid) => {
      const r = this.rooms.get(rid)!;
      return { _id: `s-${rid}`, rid, t: r.t, name: r.name ?? rid };
    });
  }

  async joinedPublicChannels(): Promise<RcRoom[]> {
    return [...this.botRooms].map((id) => this.rooms.get(id)!).filter((r) => r.t === "c");
  }

  async userInfo(q: { userId?: string; username?: string }): Promise<RcUser | undefined> {
    return [...this.users.values()].find((u) => u._id === q.userId || u.username === q.username);
  }

  async directRoom(username: string): Promise<string> {
    const existing = [...this.rooms.values()].find((r) => r.t === "d" && r.usernames?.length === 2 && r.usernames.includes(username));
    if (existing) return existing._id;
    const id = `dm-${username}`;
    this.addRoom({ _id: id, t: "d", usernames: [this.bot.username, username], uids: [this.bot._id, username] });
    return id;
  }

  async download(): Promise<Buffer> {
    return Buffer.from("hello from a file");
  }

  async upload(rid: string, file: { data: Buffer; filename: string }, opts: { tmid?: string } = {}): Promise<void> {
    this.uploads.push({ rid, filename: file.filename, tmid: opts.tmid, size: file.data.length });
  }

  permalink(room: { name?: string; t: string; _id: string }, msgId: string, publicUrl?: string): string {
    return `${publicUrl ?? this.baseUrl}/${room.t === "c" ? `channel/${room.name}` : `direct/${room._id}`}?msg=${msgId}`;
  }
}
