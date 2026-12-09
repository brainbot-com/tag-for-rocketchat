import type { RcAttachment, RcMessage, RcRoom, RcSubscription, RcUser } from "./types.js";
import { normalizeEjson } from "./types.js";
import { log } from "../log.js";

export interface RcCredentials {
  username: string;
  password?: string;
  userId?: string;
  authToken?: string;
}

export class RocketChatError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown,
  ) {
    super(message);
  }
}

export interface SendOptions {
  tmid?: string;
  alias?: string;
  attachments?: RcAttachment[];
}

/** Minimal Rocket.Chat REST client for the endpoints the bridge needs. */
export class RocketChatRest {
  userId = "";
  authToken = "";
  username = "";

  constructor(
    readonly baseUrl: string,
    private readonly creds: RcCredentials,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  async login(): Promise<RcUser> {
    if (this.creds.userId && this.creds.authToken) {
      this.userId = this.creds.userId;
      this.authToken = this.creds.authToken;
    } else {
      const res = await this.request<{ data: { userId: string; authToken: string } }>("POST", "login", {
        body: { user: this.creds.username, password: this.creds.password },
        auth: false,
      });
      this.userId = res.data.userId;
      this.authToken = res.data.authToken;
    }
    const me = await this.request<RcUser & { username: string }>("GET", "me");
    this.username = me.username;
    return me;
  }

  private headers(auth: boolean): Record<string, string> {
    return auth ? { "X-User-Id": this.userId, "X-Auth-Token": this.authToken } : {};
  }

  async request<T>(
    method: "GET" | "POST",
    path: string,
    opts: { query?: Record<string, string | number | undefined>; body?: unknown; auth?: boolean; form?: FormData } = {},
  ): Promise<T> {
    const url = new URL(`${this.baseUrl}/api/v1/${path}`);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = this.headers(opts.auth !== false);
    let body: string | FormData | undefined;
    if (opts.form) body = opts.form;
    else if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.body);
    }
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(url, { method, headers, body });
      if (res.status === 429 && attempt < 4) {
        const wait = Number(res.headers.get("x-ratelimit-reset")) - Date.now();
        await new Promise((r) => setTimeout(r, Math.min(Math.max(wait, 1000), 30_000)));
        continue;
      }
      const text = await res.text();
      let json: any;
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        json = { raw: text };
      }
      if (!res.ok || json.success === false || json.status === "error") {
        throw new RocketChatError(`Rocket.Chat ${method} ${path} failed (${res.status}): ${json.error ?? json.message ?? text.slice(0, 200)}`, res.status, json);
      }
      return normalizeEjson(json) as T;
    }
  }

  // ---- messages -------------------------------------------------------------

  async sendMessage(rid: string, text: string, opts: SendOptions = {}): Promise<RcMessage> {
    const message: Record<string, unknown> = { rid, msg: text };
    if (opts.tmid) message.tmid = opts.tmid;
    if (opts.alias) message.alias = opts.alias;
    if (opts.attachments) message.attachments = opts.attachments;
    const res = await this.request<{ message: RcMessage }>("POST", "chat.sendMessage", { body: { message } });
    return res.message;
  }

  async updateMessage(rid: string, msgId: string, text: string): Promise<void> {
    await this.request("POST", "chat.update", { body: { roomId: rid, msgId, text } });
  }

  async deleteMessage(rid: string, msgId: string): Promise<void> {
    await this.request("POST", "chat.delete", { body: { roomId: rid, msgId } });
  }

  async react(msgId: string, emoji: string, shouldReact = true): Promise<void> {
    await this.request("POST", "chat.react", { body: { messageId: msgId, emoji, shouldReact } });
  }

  async getMessage(msgId: string): Promise<RcMessage | undefined> {
    try {
      const res = await this.request<{ message: RcMessage }>("GET", "chat.getMessage", { query: { msgId } });
      return res.message;
    } catch (err) {
      if (err instanceof RocketChatError && (err.status === 400 || err.status === 404)) return undefined;
      throw err;
    }
  }

  /** Thread replies in chronological order (root not included). */
  async threadMessages(tmid: string, count = 50): Promise<RcMessage[]> {
    const res = await this.request<{ messages: RcMessage[]; total: number }>("GET", "chat.getThreadMessages", {
      query: { tmid, count, sort: JSON.stringify({ ts: -1 }) },
    });
    return [...res.messages].sort((a, b) => +new Date(a.ts) - +new Date(b.ts));
  }

  /** Room history, chronological. */
  async history(room: Pick<RcRoom, "_id" | "t">, opts: { count?: number; oldest?: string; latest?: string } = {}): Promise<RcMessage[]> {
    const endpoint = room.t === "c" ? "channels.history" : room.t === "p" ? "groups.history" : "im.history";
    const res = await this.request<{ messages: RcMessage[] }>("GET", endpoint, {
      query: { roomId: room._id, count: opts.count ?? 50, oldest: opts.oldest, latest: opts.latest },
    });
    return [...res.messages].sort((a, b) => +new Date(a.ts) - +new Date(b.ts));
  }

  async search(roomId: string, text: string, count = 20): Promise<RcMessage[]> {
    const res = await this.request<{ messages: RcMessage[] }>("GET", "chat.search", { query: { roomId, searchText: text, count } });
    return res.messages;
  }

  // ---- rooms & users --------------------------------------------------------

  async roomInfo(roomId: string): Promise<RcRoom | undefined> {
    try {
      const res = await this.request<{ room: RcRoom }>("GET", "rooms.info", { query: { roomId } });
      return res.room;
    } catch (err) {
      if (err instanceof RocketChatError && err.status < 500) return undefined;
      throw err;
    }
  }

  async roomByName(name: string): Promise<RcRoom | undefined> {
    try {
      const res = await this.request<{ room: RcRoom }>("GET", "rooms.info", { query: { roomName: name.replace(/^#/, "") } });
      return res.room;
    } catch (err) {
      if (err instanceof RocketChatError && err.status < 500) return undefined;
      throw err;
    }
  }

  async subscriptions(): Promise<RcSubscription[]> {
    const res = await this.request<{ update: RcSubscription[] }>("GET", "subscriptions.get");
    return res.update;
  }

  async joinedPublicChannels(): Promise<RcRoom[]> {
    const res = await this.request<{ channels: RcRoom[] }>("GET", "channels.list.joined", { query: { count: 500 } });
    return res.channels;
  }

  async userInfo(query: { userId?: string; username?: string }): Promise<RcUser | undefined> {
    try {
      const res = await this.request<{ user: RcUser }>("GET", "users.info", { query });
      return res.user;
    } catch (err) {
      if (err instanceof RocketChatError && err.status < 500) return undefined;
      throw err;
    }
  }

  /** Open (or reuse) a 1:1 DM with a user; returns the room ID. */
  async directRoom(username: string): Promise<string> {
    const res = await this.request<{ room: { _id?: string; rid?: string } }>("POST", "im.create", { body: { username } });
    return res.room.rid ?? res.room._id!;
  }

  // ---- files ----------------------------------------------------------------

  fileUrl(file: { _id: string; name: string }): string {
    return `${this.baseUrl}/file-upload/${file._id}/${encodeURIComponent(file.name)}`;
  }

  async download(urlOrPath: string, maxBytes = 100 * 1024 * 1024): Promise<Buffer> {
    const url = urlOrPath.startsWith("http") ? urlOrPath : `${this.baseUrl}${urlOrPath.startsWith("/") ? "" : "/"}${urlOrPath}`;
    const res = await fetch(url, {
      headers: { ...this.headers(true), Cookie: `rc_uid=${this.userId}; rc_token=${this.authToken}` },
    });
    if (!res.ok) throw new RocketChatError(`download ${url} failed (${res.status})`, res.status, null);
    const len = Number(res.headers.get("content-length") ?? 0);
    if (len > maxBytes) throw new Error(`File too large (${len} bytes)`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new Error(`File too large (${buf.length} bytes)`);
    return buf;
  }

  /** Upload a file into a room (optionally a thread). Uses rooms.media + mediaConfirm, falls back to rooms.upload. */
  async upload(rid: string, file: { data: Buffer; filename: string; mime?: string }, opts: { msg?: string; tmid?: string } = {}): Promise<void> {
    const blob = new Blob([new Uint8Array(file.data)], { type: file.mime ?? "application/octet-stream" });
    try {
      const form = new FormData();
      form.append("file", blob, file.filename);
      const res = await this.request<{ file: { _id: string } }>("POST", `rooms.media/${rid}`, { form });
      const body: Record<string, string> = {};
      if (opts.msg) body.msg = opts.msg;
      if (opts.tmid) body.tmid = opts.tmid;
      await this.request("POST", `rooms.mediaConfirm/${rid}/${res.file._id}`, { body });
    } catch (err) {
      if (!(err instanceof RocketChatError) || err.status !== 404) throw err;
      log.debug("rooms.media not available, falling back to rooms.upload");
      const form = new FormData();
      form.append("file", blob, file.filename);
      if (opts.msg) form.append("msg", opts.msg);
      if (opts.tmid) form.append("tmid", opts.tmid);
      await this.request("POST", `rooms.upload/${rid}`, { form });
    }
  }

  permalink(room: { name?: string; t: string; _id: string }, msgId: string, publicUrl?: string): string {
    const path = room.t === "c" ? `channel/${room.name}` : room.t === "p" ? `group/${room.name}` : `direct/${room._id}`;
    return `${(publicUrl ?? this.baseUrl).replace(/\/+$/, "")}/${path}?msg=${msgId}`;
  }
}
