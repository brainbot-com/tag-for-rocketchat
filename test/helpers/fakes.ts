import type { Block, Chat, ChatFile, ChatMessage, ChatUser, KV, Log, PostOptions, RoomInfo, RoomType, Scheduler, View } from "../../app/src/ports";
import { splitMessage } from "../../app/src/core/format";

/** Key-value store with tags, round-tripping values through JSON like a database would. */
export class MemoryKV implements KV {
  readonly data = new Map<string, { v: string; tags: string[] }>();

  async get<T>(key: string): Promise<T | undefined> {
    const r = this.data.get(key);
    return r ? (JSON.parse(r.v) as T) : undefined;
  }

  async put(key: string, value: unknown, tags: string[] = []): Promise<void> {
    const prev = this.data.get(key);
    const want = [...new Set(tags)];
    // Apps-Engine persistence matches the exact association list: a key must keep its tags.
    if (prev && prev.tags.join("\u0000") !== want.join("\u0000")) {
      throw new Error(`KV key ${key} written with tags [${want}] but has [${prev.tags}]`);
    }
    if (prev) this.data.delete(key);
    this.data.set(key, { v: JSON.stringify(value), tags: want });
  }

  async del(key: string): Promise<void> {
    this.data.delete(key);
  }

  async list<T>(tag: string): Promise<T[]> {
    const out: T[] = [];
    for (const r of this.data.values()) if (r.tags.includes(tag)) out.push(JSON.parse(r.v) as T);
    return out;
  }

  async delTag(tag: string): Promise<void> {
    for (const [k, r] of [...this.data]) if (r.tags.includes(tag)) this.data.delete(k);
  }
}

export interface FakeMessage extends ChatMessage {
  blocks?: Block[];
  alias?: string;
}

export interface FakeRoom {
  id: string;
  type: RoomType;
  name?: string;
  /** DM members other than the bot. */
  usernames?: string[];
}

/** In-memory Rocket.Chat as the app sees it through the Chat port. */
export class FakeChat implements Chat {
  readonly bot = { id: "BOTID", username: "claude.bot", displayName: "Claude" };
  readonly users = new Map<string, ChatUser>();
  readonly rooms = new Map<string, FakeRoom>();
  readonly members = new Set<string>();
  readonly messages: FakeMessage[] = [];
  readonly ephemerals: { userId: string; roomId: string; text: string; threadId?: string | null; blocks?: Block[] }[] = [];
  readonly uploads: { roomId: string; threadId: string | null; filename: string; data: Buffer }[] = [];
  readonly views: { triggerId: string; userId: string; kind: "modal" | "contextualBar"; view: View }[] = [];
  readonly typingLog: { roomId: string; on: boolean }[] = [];
  fileContent = Buffer.from("%PDF-1.4 fake");
  /** Make post() with a task title fail, like a server that refuses aliases. */
  rejectAliases = false;
  private n = 0;
  private clock = 0;

  constructor() {
    this.users.set(this.bot.id, { id: this.bot.id, username: this.bot.username, roles: ["bot"], type: "app", active: true });
  }

  private now(): Date {
    this.clock = Math.max(this.clock + 1, Date.now());
    return new Date(this.clock);
  }

  addUser(u: { id: string; username: string; roles?: string[]; type?: string; name?: string }): ChatUser {
    const user: ChatUser = { id: u.id, username: u.username, name: u.name, roles: u.roles || ["user"], type: u.type || "user", active: true };
    this.users.set(user.id, user);
    return user;
  }

  addRoom(r: FakeRoom, botMember = true): FakeRoom {
    this.rooms.set(r.id, r);
    if (botMember) this.members.add(r.id);
    return r;
  }

  userByName(username: string): ChatUser {
    const u = [...this.users.values()].find((x) => x.username === username);
    if (!u) throw new Error(`no user ${username}`);
    return u;
  }

  /** A person posts. Returns the message to hand to the router. */
  say(roomId: string, username: string, text: string, opts: { threadId?: string; files?: ChatFile[] } = {}): FakeMessage {
    const u = this.userByName(username);
    const msg: FakeMessage = {
      id: `m${++this.n}`,
      roomId,
      text,
      ts: this.now(),
      author: { id: u.id, username: u.username, name: u.name },
      files: opts.files || [],
      ...(opts.threadId ? { threadId: opts.threadId } : {}),
    };
    this.messages.push(msg);
    return msg;
  }

  find(id: string): FakeMessage | undefined {
    return this.messages.find((m) => m.id === id);
  }

  byBot(): FakeMessage[] {
    return this.messages.filter((m) => m.author.id === this.bot.id);
  }

  inThread(threadId: string): FakeMessage[] {
    return this.messages.filter((m) => m.threadId === threadId);
  }

  inRoom(roomId: string, opts: { topLevel?: boolean } = {}): FakeMessage[] {
    return this.messages.filter((m) => m.roomId === roomId && (!opts.topLevel || !m.threadId));
  }

  // ---- Chat port -------------------------------------------------------------

  async siteUrl(): Promise<string> {
    return "https://chat.example.com";
  }

  private info(r: FakeRoom): RoomInfo {
    const usernames = r.type === "d" ? (r.usernames || []).slice() : [];
    const isGroupDm = r.type === "d" && usernames.length > 1;
    const label = r.type === "d" ? (isGroupDm ? `group DM with ${usernames.map((u) => `@${u}`).join(", ")}` : `DM with @${usernames[0]}`) : `#${r.name}`;
    return { id: r.id, type: r.type, name: r.name, label, isGroupDm, usernames };
  }

  async room(id: string): Promise<RoomInfo | undefined> {
    const r = this.rooms.get(id);
    return r ? this.info(r) : undefined;
  }

  async roomByRef(ref: string): Promise<RoomInfo | undefined> {
    const name = ref.replace(/^#/, "");
    const r = this.rooms.get(ref) || [...this.rooms.values()].find((x) => x.name === name);
    return r ? this.info(r) : undefined;
  }

  forgetRoom(): void {}

  async memberRoomIds(): Promise<string[]> {
    return [...this.members];
  }

  async isMember(roomId: string): Promise<boolean> {
    return this.members.has(roomId);
  }

  async user(q: { id?: string; username?: string }): Promise<ChatUser | undefined> {
    return [...this.users.values()].find((u) => (q.id && u.id === q.id) || (q.username && u.username === q.username));
  }

  async getMessage(id: string): Promise<ChatMessage | undefined> {
    const m = this.find(id);
    return m ? structuredClone(m) : undefined;
  }

  async history(roomId: string, opts: { limit: number; before?: Date; after?: Date; includeThreads?: boolean }): Promise<ChatMessage[]> {
    return this.messages
      .filter(
        (m) =>
          m.roomId === roomId &&
          (opts.includeThreads || !m.threadId) &&
          (!opts.before || m.ts < opts.before) &&
          (!opts.after || m.ts > opts.after),
      )
      .slice(-opts.limit)
      .map((m) => structuredClone(m));
  }

  async threadReplies(threadId: string, limit: number): Promise<ChatMessage[]> {
    return this.inThread(threadId)
      .slice(-limit)
      .map((m) => structuredClone(m));
  }

  async post(roomId: string, text: string, opts: PostOptions = {}): Promise<string> {
    if (!this.rooms.has(roomId)) throw new Error(`no room ${roomId}`);
    const parts = splitMessage(text);
    let last = "";
    parts.forEach((part, i) => {
      const msg: FakeMessage = {
        id: `m${++this.n}`,
        roomId,
        text: part,
        ts: this.now(),
        author: { id: this.bot.id, username: this.bot.username },
        files: [],
        ...(opts.threadId ? { threadId: opts.threadId } : {}),
        ...(opts.taskTitle && !this.rejectAliases ? { alias: `${this.bot.displayName} [${opts.taskTitle}]` } : {}),
        ...(opts.blocks && i === parts.length - 1 ? { blocks: opts.blocks } : {}),
      };
      this.messages.push(msg);
      last = msg.id;
    });
    return last;
  }

  async update(_roomId: string, messageId: string, text: string, blocks?: Block[]): Promise<void> {
    const m = this.find(messageId);
    if (!m) throw new Error(`no message ${messageId}`);
    m.text = text;
    m.editedAt = this.now();
    if (blocks !== undefined) m.blocks = blocks.length ? blocks : undefined;
  }

  async react(messageId: string, emoji: string, on = true): Promise<void> {
    const m = this.find(messageId);
    if (!m) return;
    const reactions = (m.reactions = m.reactions || {});
    const list = reactions[emoji] || [];
    reactions[emoji] = on ? [...new Set(list.concat(this.bot.username))] : list.filter((u) => u !== this.bot.username);
  }

  async ephemeral(userId: string, roomId: string, text: string, opts: { threadId?: string | null; blocks?: Block[] } = {}): Promise<void> {
    this.ephemerals.push({ userId, roomId, text, threadId: opts.threadId, blocks: opts.blocks });
  }

  async dm(username: string, text: string): Promise<void> {
    let room = [...this.rooms.values()].find((r) => r.type === "d" && r.usernames && r.usernames.length === 1 && r.usernames[0] === username);
    if (!room) room = this.addRoom({ id: `dm-${username}`, type: "d", usernames: [username] });
    await this.post(room.id, text);
  }

  async typing(roomId: string, on: boolean): Promise<void> {
    this.typingLog.push({ roomId, on });
  }

  async download(file: ChatFile): Promise<{ data: Buffer; name: string; mime: string } | undefined> {
    return { data: this.fileContent, name: file.name, mime: file.type || "application/octet-stream" };
  }

  async upload(roomId: string, threadId: string | null, data: Buffer, filename: string): Promise<void> {
    this.uploads.push({ roomId, threadId, filename, data });
  }

  async permalink(roomId: string, messageId: string): Promise<string> {
    const r = this.rooms.get(roomId);
    const path = !r ? `channel/${roomId}` : r.type === "c" ? `channel/${r.name}` : r.type === "p" ? `group/${r.name}` : `direct/${r.id}`;
    return `https://chat.example.com/${path}?msg=${messageId}`;
  }

  async openView(triggerId: string, userId: string, kind: "modal" | "contextualBar", view: View): Promise<void> {
    this.views.push({ triggerId, userId, kind, view });
  }
}

/** Records the scheduler calls; the harness runs the jobs when it drains. */
export class FakeScheduler implements Scheduler {
  kicks = 0;
  jobs: { kind: "ambient" | "follow"; id: string; delayMs: number }[] = [];

  async kickPump(): Promise<void> {
    this.kicks++;
  }

  async flushAmbientLater(roomId: string, delayMs: number): Promise<void> {
    this.jobs.push({ kind: "ambient", id: roomId, delayMs });
  }

  async flushFollowLater(routineId: string, delayMs: number): Promise<void> {
    this.jobs.push({ kind: "follow", id: routineId, delayMs });
  }
}

export class MemoryLog implements Log {
  readonly lines: { level: string; text: string }[] = [];
  private add(level: string, args: unknown[]): void {
    this.lines.push({ level, text: args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ") });
    if (process.env.TEST_LOG) console.log(level, ...args);
  }
  debug(...args: unknown[]): void {
    this.add("debug", args);
  }
  info(...args: unknown[]): void {
    this.add("info", args);
  }
  warn(...args: unknown[]): void {
    this.add("warn", args);
  }
  error(...args: unknown[]): void {
    this.add("error", args);
  }
  errors(): string[] {
    return this.lines.filter((l) => l.level === "error").map((l) => l.text);
  }
}
