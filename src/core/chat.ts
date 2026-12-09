import type { RocketChatRest, SendOptions } from "../rocketchat/rest.js";
import type { RocketChatRealtime } from "../rocketchat/realtime.js";
import type { RcMessage, RcRoom, RcUser } from "../rocketchat/types.js";
import { splitMessage } from "./format.js";
import { log } from "../log.js";

export interface RoomInfo {
  id: string;
  type: "c" | "p" | "d" | "l";
  name?: string;
  /** "#name", "@user" (1:1 DM) or "group DM with @a, @b". */
  label: string;
  isGroupDm: boolean;
  usernames: string[];
}

interface Cached<T> {
  value: T;
  at: number;
}

/** Rocket.Chat facade used by the core: posting, room lookups with caching, membership. */
export class Chat {
  private rooms = new Map<string, Cached<RoomInfo>>();
  private users = new Map<string, Cached<RcUser | undefined>>();
  readonly memberRooms = new Set<string>();

  constructor(
    readonly rest: RocketChatRest,
    readonly realtime: RocketChatRealtime | undefined,
    readonly botUserId: string,
    readonly botUsername: string,
    readonly displayName: string,
    private readonly useAliases: boolean,
    private readonly publicUrl?: string,
  ) {}

  /** The address people use in a browser. */
  get baseUrl(): string {
    return (this.publicUrl ?? this.rest.baseUrl).replace(/\/+$/, "");
  }

  toRoomInfo(r: RcRoom): RoomInfo {
    const usernames = (r.usernames ?? []).filter((u) => u !== this.botUsername);
    const isGroupDm = r.t === "d" && (r.uids?.length ?? r.usernames?.length ?? 2) > 2;
    const label =
      r.t === "d"
        ? isGroupDm
          ? `group DM with ${usernames.map((u) => "@" + u).join(", ")}`
          : `DM with @${usernames[0] ?? "someone"}`
        : `#${r.name ?? r.fname ?? r._id}`;
    return { id: r._id, type: r.t, name: r.name, label, isGroupDm, usernames };
  }

  async room(id: string): Promise<RoomInfo | undefined> {
    const c = this.rooms.get(id);
    if (c && Date.now() - c.at < 5 * 60_000) return c.value;
    const r = await this.rest.roomInfo(id);
    if (!r) return undefined;
    const info = this.toRoomInfo(r);
    this.rooms.set(id, { value: info, at: Date.now() });
    return info;
  }

  /** Resolve "#name", "name" or a room ID. */
  async roomByRef(ref: string): Promise<RoomInfo | undefined> {
    const clean = ref.trim().replace(/^#/, "");
    if (!clean) return undefined;
    const byId = /^[A-Za-z0-9]{17,}$/.test(clean) ? await this.room(clean) : undefined;
    if (byId) return byId;
    const r = await this.rest.roomByName(clean);
    if (!r) return undefined;
    const info = this.toRoomInfo(r);
    this.rooms.set(info.id, { value: info, at: Date.now() });
    return info;
  }

  forgetRoom(id: string): void {
    this.rooms.delete(id);
  }

  async user(userId: string): Promise<RcUser | undefined> {
    const c = this.users.get(userId);
    if (c && Date.now() - c.at < 10 * 60_000) return c.value;
    const u = await this.rest.userInfo({ userId });
    this.users.set(userId, { value: u, at: Date.now() });
    return u;
  }

  async loadMemberships(): Promise<void> {
    const subs = await this.rest.subscriptions();
    this.memberRooms.clear();
    for (const s of subs) {
      this.memberRooms.add(s.rid);
      this.realtime?.watchRoom(s.rid);
    }
  }

  isMember(rid: string): boolean {
    return this.memberRooms.has(rid);
  }

  /** Post text (split if needed). Returns the last message posted. */
  async post(rid: string, text: string, opts: SendOptions & { taskTitle?: string | null } = {}): Promise<RcMessage> {
    const alias = this.useAliases ? (opts.taskTitle ? `${this.displayName} [${opts.taskTitle}]` : this.displayName) : undefined;
    let last: RcMessage | undefined;
    const parts = splitMessage(text);
    for (let i = 0; i < parts.length; i++) {
      const isLast = i === parts.length - 1;
      last = await this.rest.sendMessage(rid, parts[i], {
        tmid: opts.tmid,
        alias: opts.alias ?? alias,
        attachments: isLast ? opts.attachments : undefined,
      });
    }
    return last!;
  }

  async update(rid: string, msgId: string, text: string): Promise<void> {
    await this.rest.updateMessage(rid, msgId, splitMessage(text)[0]);
  }

  async react(msgId: string, emoji: string, on = true): Promise<void> {
    try {
      await this.rest.react(msgId, emoji, on);
    } catch (err) {
      log.debug("react failed", err);
    }
  }

  /** Send a private note to one person (Rocket.Chat has no ephemeral messages for bots). */
  async notifyUser(username: string, text: string): Promise<void> {
    const rid = await this.rest.directRoom(username);
    await this.post(rid, text);
  }

  async permalink(rid: string, msgId: string): Promise<string> {
    const r = await this.room(rid);
    return this.rest.permalink({ _id: rid, t: r?.type ?? "c", name: r?.name }, msgId, this.baseUrl);
  }

  typing(rid: string, tmid?: string | null, active = true): void {
    void this.realtime?.typing(rid, this.botUsername, tmid ?? undefined, active);
  }
}
