/** Subset of Rocket.Chat's message model that the bridge reads. */
export interface RcUserRef {
  _id: string;
  username: string;
  name?: string;
}

export interface RcFile {
  _id: string;
  name: string;
  type?: string;
  size?: number;
}

export interface RcAttachmentAction {
  type: "button";
  text: string;
  msg?: string;
  msg_in_chat_window?: boolean;
  msg_processing_type?: "sendMessage" | "respondWithMessage" | "respondWithQuotedMessage";
  url?: string;
}

export interface RcAttachment {
  description?: string;
  title?: string;
  title_link?: string;
  text?: string;
  type?: string;
  image_url?: string;
  image_type?: string;
  image_size?: number;
  color?: string;
  actions?: RcAttachmentAction[];
  button_alignment?: "horizontal" | "vertical";
  collapsed?: boolean;
  fields?: { short?: boolean; title: string; value: string }[];
}

export interface RcMessage {
  _id: string;
  rid: string;
  msg: string;
  ts: string | Date;
  u: RcUserRef;
  tmid?: string;
  t?: string; // system message type, e.g. "au" (user added), "uj" (user joined)
  alias?: string;
  mentions?: RcUserRef[];
  editedAt?: string | Date;
  editedBy?: RcUserRef;
  attachments?: RcAttachment[];
  file?: RcFile;
  files?: RcFile[];
  reactions?: Record<string, { usernames: string[] }>;
  bot?: unknown;
  tcount?: number;
  _hidden?: boolean;
  _updatedAt?: string | Date;
}

export interface RcRoom {
  _id: string;
  t: "c" | "p" | "d" | "l";
  name?: string;
  fname?: string;
  usernames?: string[];
  uids?: string[];
  usersCount?: number;
  teamMain?: boolean;
  archived?: boolean;
}

export interface RcSubscription {
  _id: string;
  rid: string;
  t: "c" | "p" | "d" | "l";
  name: string;
  fname?: string;
  open?: boolean;
}

export interface RcUser {
  _id: string;
  username: string;
  name?: string;
  roles?: string[];
  type?: string; // "user" | "bot" | "app"
  active?: boolean;
  utcOffset?: number;
}

/** Normalize EJSON dates ({$date: n}) recursively. */
export function normalizeEjson<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => normalizeEjson(v)) as unknown as T;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (Object.keys(obj).length === 1 && "$date" in obj) {
      return new Date(obj.$date as number).toISOString() as unknown as T;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) out[k] = normalizeEjson(v);
    return out as T;
  }
  return value;
}

export function toDate(v: string | Date | undefined): Date | undefined {
  if (!v) return undefined;
  return v instanceof Date ? v : new Date(v);
}
