import type { IMessage, IMessageRaw } from "@rocket.chat/apps-engine/definition/messages";
import type { IRoom } from "@rocket.chat/apps-engine/definition/rooms";
import type { IUser } from "@rocket.chat/apps-engine/definition/users";
import type { ChatFile, ChatMessage, ChatUser, RoomInfo, RoomType } from "../ports";

function toDate(v: unknown): Date {
  if (v instanceof Date) return v;
  if (typeof v === "string" || typeof v === "number") return new Date(v);
  return new Date();
}

function filesOf(m: { file?: any; files?: any[] }): ChatFile[] {
  const out: ChatFile[] = [];
  const list: any[] = Array.isArray(m.files) && m.files.length ? m.files : m.file ? [m.file] : [];
  for (const f of list) {
    if (!f || !f._id) continue;
    if (out.some((x) => x.id === f._id)) continue;
    out.push({ id: String(f._id), name: String(f.name || "file"), type: f.type ? String(f.type) : undefined });
  }
  return out;
}

function attachmentText(attachments: any[] | undefined): string | undefined {
  if (!Array.isArray(attachments) || !attachments.length) return undefined;
  const parts: string[] = [];
  for (const a of attachments) {
    if (!a) continue;
    for (const k of ["title", "description", "text"]) {
      const v = a[k];
      if (typeof v === "string" && v.trim()) parts.push(v.trim());
      else if (v && typeof v === "object" && typeof v.value === "string" && v.value.trim()) parts.push(v.value.trim());
    }
  }
  return parts.length ? parts.join("\n") : undefined;
}

function reactionsOf(r: any): Record<string, string[]> | undefined {
  if (!r || typeof r !== "object") return undefined;
  const out: Record<string, string[]> = {};
  for (const emoji of Object.keys(r)) {
    const v = r[emoji];
    const names: string[] = [];
    const entries = Array.isArray(v) ? v : [v];
    for (const e of entries) if (e && Array.isArray(e.usernames)) for (const u of e.usernames) names.push(String(u));
    out[emoji] = names;
  }
  return out;
}

/** A message from an event (IMessage). */
export function fromMessage(m: IMessage): ChatMessage {
  const any = m as any;
  const unmapped = any._unmappedProperties_ || {};
  const sender: any = m.sender || {};
  return {
    id: String(m.id),
    roomId: m.room ? m.room.id : String(any.rid || ""),
    threadId: m.threadId || undefined,
    text: m.text || "",
    ts: toDate(m.createdAt),
    editedAt: m.editedAt ? toDate(m.editedAt) : undefined,
    author: { id: String(sender.id || sender._id || ""), username: String(sender.username || ""), name: sender.name },
    type: (m.type as string) || unmapped.t || undefined,
    files: filesOf(m),
    attachmentText: attachmentText(m.attachments as any[]),
    threadCount: typeof unmapped.tcount === "number" ? unmapped.tcount : undefined,
    isBot: sender.type === "bot" || sender.type === "app" || !!unmapped.bot,
    reactions: reactionsOf(m.reactions),
  };
}

/** A message from IRoomRead.getMessages (IMessageRaw). */
export function fromRawMessage(m: IMessageRaw): ChatMessage {
  const any = m as any;
  const sender: any = m.sender || {};
  return {
    id: String(m.id),
    roomId: String(m.roomId),
    threadId: m.threadId || undefined,
    text: m.text || "",
    ts: toDate(m.createdAt),
    editedAt: m.editedAt ? toDate(m.editedAt) : undefined,
    author: { id: String(sender._id || sender.id || ""), username: String(sender.username || ""), name: sender.name },
    type: any.type || any.t || undefined,
    files: filesOf(any),
    attachmentText: attachmentText(m.attachments as any[]),
    threadCount: typeof any.threadMsgCount === "number" ? any.threadMsgCount : typeof any.tcount === "number" ? any.tcount : undefined,
    isBot: sender.type === "bot" || sender.type === "app" || !!any.bot,
    reactions: reactionsOf(m.reactions),
  };
}

export function fromUser(u: IUser): ChatUser {
  return {
    id: u.id,
    username: u.username,
    name: u.name,
    roles: Array.isArray(u.roles) ? u.roles : [],
    type: u.type as string,
    active: u.isEnabled !== false,
    utcOffset: typeof u.utcOffset === "number" ? u.utcOffset : undefined,
  };
}

export function fromRoom(r: IRoom, botUsername: string): RoomInfo {
  const type = (r.type as string) as RoomType;
  const others = (r.usernames || []).filter((u) => u !== botUsername);
  const isGroupDm = type === "d" && others.length > 1;
  let label: string;
  if (type === "d") label = isGroupDm ? `group DM with ${others.map((u) => `@${u}`).join(", ")}` : `DM with @${others[0] || "someone"}`;
  else if (type === "l") label = `livechat room ${r.id}`;
  else label = `#${r.slugifiedName || r.displayName || r.id}`;
  return { id: r.id, type, name: type === "c" || type === "p" ? r.slugifiedName : undefined, label, isGroupDm, usernames: type === "d" ? others : [] };
}
