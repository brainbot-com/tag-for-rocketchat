/**
 * The boundaries between the Claude Tag core and the outside world. The Rocket.Chat
 * Apps-Engine implements these in src/rc/*; tests implement them in memory.
 */

export type RoomType = "c" | "p" | "d" | "l";

export interface RoomInfo {
  id: string;
  type: RoomType;
  name?: string;
  /** "#name", "DM with @user" or "group DM with @a, @b". */
  label: string;
  isGroupDm: boolean;
  /** Members other than the bot (known for DMs only). */
  usernames: string[];
}

export interface ChatFile {
  id: string;
  name: string;
  type?: string;
}

export interface ChatMessage {
  id: string;
  roomId: string;
  threadId?: string;
  text: string;
  ts: Date;
  editedAt?: Date;
  author: { id: string; username: string; name?: string };
  /** Rocket.Chat system message type (uj, au, rm, ...); empty for normal messages. */
  type?: string;
  files: ChatFile[];
  /** Text carried in attachments (descriptions, quotes), for transcripts. */
  attachmentText?: string;
  threadCount?: number;
  /** Message posted by an integration or bot rather than a person. */
  isBot?: boolean;
  reactions?: Record<string, string[]>;
}

export interface ChatUser {
  id: string;
  username: string;
  name?: string;
  roles: string[];
  type?: string;
  active: boolean;
  utcOffset?: number;
}

/** UIKit layout blocks, passed through as plain JSON. */
export type Block = Record<string, unknown>;

/** A UIKit surface (modal or contextual bar). */
export interface View {
  id: string;
  title: Block;
  blocks: Block[];
  submit?: Block;
  close?: Block;
}

export interface PostOptions {
  threadId?: string | null;
  /** Per-task display name ("Claude [fixing the deploy]"). */
  taskTitle?: string | null;
  blocks?: Block[];
}

export interface Chat {
  readonly bot: { id: string; username: string; displayName: string };
  siteUrl(): Promise<string>;
  room(id: string): Promise<RoomInfo | undefined>;
  /** "#name", "name" or a room ID. */
  roomByRef(ref: string): Promise<RoomInfo | undefined>;
  forgetRoom(id: string): void;
  /** Rooms the bot user is subscribed to. */
  memberRoomIds(): Promise<string[]>;
  isMember(roomId: string): Promise<boolean>;
  user(idOrUsername: { id?: string; username?: string }): Promise<ChatUser | undefined>;
  getMessage(id: string): Promise<ChatMessage | undefined>;
  /** Recent messages, oldest first: top-level only unless includeThreads. */
  history(roomId: string, opts: { limit: number; before?: Date; after?: Date; includeThreads?: boolean }): Promise<ChatMessage[]>;
  /** Replies of a thread, oldest first (without the root). */
  threadReplies(threadId: string, limit: number): Promise<ChatMessage[]>;
  /** Post text (split when long); returns the ID of the last message posted. */
  post(roomId: string, text: string, opts?: PostOptions): Promise<string>;
  /** Replace a message's text; blocks: undefined keeps them, [] removes them. */
  update(roomId: string, messageId: string, text: string, blocks?: Block[]): Promise<void>;
  react(messageId: string, emoji: string, on?: boolean): Promise<void>;
  /** Message only one person sees, in the given room. */
  ephemeral(userId: string, roomId: string, text: string, opts?: { threadId?: string | null; blocks?: Block[] }): Promise<void>;
  /** Direct message from the bot. */
  dm(username: string, text: string): Promise<void>;
  typing(roomId: string, on: boolean): Promise<void>;
  download(file: ChatFile): Promise<{ data: Buffer; name: string; mime: string } | undefined>;
  upload(roomId: string, threadId: string | null, data: Buffer, filename: string): Promise<void>;
  permalink(roomId: string, messageId: string): Promise<string>;
  /** Open a modal or the contextual bar for a person, from a slash command's trigger. */
  openView(triggerId: string, userId: string, kind: "modal" | "contextualBar", view: View): Promise<void>;
}

/** Key-value storage. Tags group records for listing; a key must keep the same tags. */
export interface KV {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown, tags?: string[]): Promise<void>;
  del(key: string): Promise<void>;
  list<T>(tag: string): Promise<T[]>;
  delTag(tag: string): Promise<void>;
}

export interface HttpRequest {
  headers?: Record<string, string>;
  json?: unknown;
  body?: Buffer;
  query?: Record<string, string | number | undefined>;
  /** Return the body as bytes. */
  binary?: boolean;
  timeoutMs?: number;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
  data?: Buffer;
}

export interface HttpClient {
  request(method: "GET" | "POST" | "DELETE" | "PATCH", url: string, req?: HttpRequest): Promise<HttpResponse>;
}

export interface Log {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

/** Runs work later, outside the current call (Apps-Engine scheduler in production). */
export interface Scheduler {
  /** Make sure the event pump runs soon. */
  kickPump(): Promise<void>;
  /** Run the ambient batch of a channel after a delay. */
  flushAmbientLater(roomId: string, delayMs: number): Promise<void>;
  /** Run the forwarded messages of a channel follow after a delay. */
  flushFollowLater(routineId: string, delayMs: number): Promise<void>;
}
