import { createHash, randomBytes } from "crypto";
import type { KV } from "./ports";

export type SessionKind = "channel" | "thread" | "dm";
export type SessionProfile = "router" | "worker";

export interface SessionRecord {
  id: string; // Managed Agents session ID
  key: string; // ch:<rid> | th:<rid>:<tmid> | dm:<rid>
  kind: SessionKind;
  profile: SessionProfile;
  roomId: string;
  threadId: string | null;
  status: "active" | "closed";
  title: string | null;
  model: string;
  fast: boolean;
  createdBy: string | null;
  origin: string;
  configHash: string;
  createdAt: number;
  lastActivityAt: number;
  costCents: number;
}

export interface ThreadState {
  key: string;
  muted: boolean;
  fast: boolean;
  title: string | null;
  /** Claude posted in this thread at least once. */
  participated: boolean;
}

export interface ChannelState {
  roomId: string;
  participation: string | null;
  messagesSincePost: number;
  lastMentionAt: number | null;
  lastPostAt: number | null;
  introPosted: boolean;
}

export type RoutineKind = "schedule" | "follow" | "webhook";

export interface RoutineRecord {
  id: string;
  kind: RoutineKind;
  roomId: string;
  threadId: string | null;
  title: string;
  prompt: string;
  cron: string | null;
  timezone: string | null;
  watchRoomId: string | null;
  createdBy: string;
  enabled: boolean;
  createdAt: number;
  lastRunAt: number | null;
  nextRunAt: number | null;
  secret: string | null;
  reportIn: "thread" | "channel";
}

export interface ApprovalRecord {
  id: string;
  kind: "tool" | "crosspost";
  sessionId: string;
  eventId: string | null;
  roomId: string;
  threadId: string | null;
  requestedBy: string | null;
  summary: string;
  payload: string | null;
  status: "pending" | "approved" | "denied" | "expired";
  createdAt: number;
  messageId: string | null;
}

export interface PostedMessage {
  msgId: string;
  sessionId: string;
  roomId: string;
  threadId: string | null;
  kind: "reply" | "checklist" | "crosspost" | "approval" | "notice";
  createdAt: number;
}

export interface AuditEntry {
  at: number;
  roomId: string | null;
  threadId: string | null;
  sessionId: string | null;
  actor: string | null;
  action: string;
  detail: unknown;
}

export function shortId(len = 6): string {
  return randomBytes(12)
    .toString("base64")
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(0, len)
    .toLowerCase();
}

/** Deterministic short ID, so retries of the same event map to the same record. */
export function stableId(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 10);
}

export function monthKey(at = Date.now()): string {
  return new Date(at).toISOString().slice(0, 7);
}

/** Typed access to everything the app persists. */
export class Store {
  constructor(readonly kv: KV) {}

  // ---- sessions -------------------------------------------------------------

  async insertSession(s: SessionRecord): Promise<void> {
    await this.kv.put(`s:${s.id}`, s, [`s-room:${s.roomId}`]);
    await this.kv.put(`s-key:${s.key}`, { id: s.id });
    if (s.status === "active") await this.kv.put(`s-active:${s.id}`, { id: s.id }, ["s-active"]);
  }

  session(id: string): Promise<SessionRecord | undefined> {
    return this.kv.get<SessionRecord>(`s:${id}`);
  }

  private async saveSession(s: SessionRecord): Promise<void> {
    await this.kv.put(`s:${s.id}`, s, [`s-room:${s.roomId}`]);
  }

  async patchSession(id: string, patch: Partial<SessionRecord>): Promise<SessionRecord | undefined> {
    const cur = await this.session(id);
    if (!cur) return undefined;
    const next = { ...cur, ...patch };
    await this.saveSession(next);
    return next;
  }

  /** The newest session for a key, active or not. */
  async lastSessionForKey(key: string): Promise<SessionRecord | undefined> {
    const ptr = await this.kv.get<{ id: string }>(`s-key:${key}`);
    return ptr ? this.session(ptr.id) : undefined;
  }

  async activeSession(key: string): Promise<SessionRecord | undefined> {
    const s = await this.lastSessionForKey(key);
    return s && s.status === "active" ? s : undefined;
  }

  async activeSessions(): Promise<SessionRecord[]> {
    const ptrs = await this.kv.list<{ id: string }>("s-active");
    const out: SessionRecord[] = [];
    for (const p of ptrs) {
      const s = await this.session(p.id);
      if (s && s.status === "active") out.push(s);
    }
    return out;
  }

  async sessionsInRoom(roomId: string, limit = 20): Promise<SessionRecord[]> {
    const all = await this.kv.list<SessionRecord>(`s-room:${roomId}`);
    return all.sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
  }

  async activeThreadSessionsInRoom(roomId: string): Promise<SessionRecord[]> {
    const all = await this.kv.list<SessionRecord>(`s-room:${roomId}`);
    return all
      .filter((s) => s.kind === "thread" && s.status === "active")
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
      .slice(0, 20);
  }

  async closeSession(id: string): Promise<void> {
    await this.patchSession(id, { status: "closed" });
    await this.kv.del(`s-active:${id}`);
  }

  async touchSession(id: string, at = Date.now()): Promise<void> {
    await this.patchSession(id, { lastActivityAt: at });
  }

  /** Record cumulative session cost; returns the delta added to this month's spend. */
  async recordSessionCost(id: string, cumulativeCents: number): Promise<number> {
    const s = await this.session(id);
    if (!s) return 0;
    const delta = cumulativeCents - s.costCents;
    if (delta <= 0) return 0;
    await this.patchSession(id, { costCents: cumulativeCents });
    const month = monthKey();
    const key = `spend:${month}:${id}`;
    const cur = await this.kv.get<{ roomId: string; cents: number }>(key);
    await this.kv.put(key, { roomId: s.roomId, cents: (cur ? cur.cents : 0) + delta }, [`spend:${month}`, `spend:${month}:${s.roomId}`]);
    return delta;
  }

  async monthSpendCents(roomId?: string, month = monthKey()): Promise<number> {
    const rows = await this.kv.list<{ roomId: string; cents: number }>(roomId ? `spend:${month}:${roomId}` : `spend:${month}`);
    let sum = 0;
    for (const r of rows) sum += r.cents;
    return sum;
  }

  async spendByRoom(month = monthKey()): Promise<{ roomId: string; cents: number }[]> {
    const rows = await this.kv.list<{ roomId: string; cents: number }>(`spend:${month}`);
    const by: Record<string, number> = {};
    for (const r of rows) by[r.roomId] = (by[r.roomId] || 0) + r.cents;
    return Object.keys(by)
      .map((roomId) => ({ roomId, cents: by[roomId] }))
      .sort((a, b) => b.cents - a.cents);
  }

  // ---- threads & channels ---------------------------------------------------

  async thread(key: string): Promise<ThreadState> {
    const t = await this.kv.get<ThreadState>(`th:${key}`);
    return t || { key, muted: false, fast: false, title: null, participated: false };
  }

  async updateThread(key: string, patch: Partial<Omit<ThreadState, "key">>): Promise<void> {
    const cur = await this.thread(key);
    await this.kv.put(`th:${key}`, { ...cur, ...patch });
  }

  async channel(roomId: string): Promise<ChannelState> {
    const c = await this.kv.get<ChannelState>(`ch:${roomId}`);
    return c || { roomId, participation: null, messagesSincePost: 0, lastMentionAt: null, lastPostAt: null, introPosted: false };
  }

  async updateChannel(roomId: string, patch: Partial<Omit<ChannelState, "roomId">>): Promise<void> {
    const cur = await this.channel(roomId);
    await this.kv.put(`ch:${roomId}`, { ...cur, ...patch });
  }

  // ---- posted messages ------------------------------------------------------

  async recordPosted(p: Omit<PostedMessage, "createdAt">): Promise<void> {
    await this.kv.put(`p:${p.msgId}`, { ...p, createdAt: Date.now() });
    if (p.threadId) await this.updateThread(`${p.roomId}:${p.threadId}`, { participated: true });
  }

  posted(msgId: string): Promise<PostedMessage | undefined> {
    return this.kv.get<PostedMessage>(`p:${msgId}`);
  }

  // ---- memory stores --------------------------------------------------------

  memoryStore(scopeKey: string): Promise<{ scopeKey: string; storeId: string; name: string } | undefined> {
    return this.kv.get(`mem:${scopeKey}`);
  }

  async saveMemoryStore(scopeKey: string, storeId: string, name: string): Promise<void> {
    await this.kv.put(`mem:${scopeKey}`, { scopeKey, storeId, name }, ["mem"]);
  }

  memoryStores(): Promise<{ scopeKey: string; storeId: string; name: string }[]> {
    return this.kv.list("mem");
  }

  // ---- routines -------------------------------------------------------------

  private routineTags(r: RoutineRecord): string[] {
    const tags = ["r", `r-room:${r.roomId}`];
    if (r.kind === "follow" && r.watchRoomId) tags.push(`r-follow:${r.watchRoomId}`);
    return tags;
  }

  async insertRoutine(r: RoutineRecord): Promise<void> {
    await this.kv.put(`r:${r.id}`, r, this.routineTags(r));
  }

  routine(id: string): Promise<RoutineRecord | undefined> {
    return this.kv.get<RoutineRecord>(`r:${id}`);
  }

  async routinesInRoom(roomId: string): Promise<RoutineRecord[]> {
    return (await this.kv.list<RoutineRecord>(`r-room:${roomId}`)).sort((a, b) => a.createdAt - b.createdAt);
  }

  async allRoutines(): Promise<RoutineRecord[]> {
    return (await this.kv.list<RoutineRecord>("r")).sort((a, b) => a.createdAt - b.createdAt);
  }

  async dueRoutines(now = Date.now()): Promise<RoutineRecord[]> {
    return (await this.allRoutines()).filter((r) => r.enabled && r.kind === "schedule" && r.nextRunAt != null && r.nextRunAt <= now);
  }

  async followsOf(watchRoomId: string): Promise<RoutineRecord[]> {
    return (await this.kv.list<RoutineRecord>(`r-follow:${watchRoomId}`)).filter((r) => r.enabled);
  }

  async updateRoutine(id: string, patch: Partial<RoutineRecord>): Promise<RoutineRecord | undefined> {
    const cur = await this.routine(id);
    if (!cur) return undefined;
    const next = { ...cur, ...patch, id: cur.id, kind: cur.kind, roomId: cur.roomId, watchRoomId: cur.watchRoomId };
    await this.kv.put(`r:${id}`, next, this.routineTags(next));
    return next;
  }

  async deleteRoutine(id: string): Promise<void> {
    await this.kv.del(`r:${id}`);
    await this.kv.del(`fol:${id}`);
  }

  // ---- approvals ------------------------------------------------------------

  async insertApproval(a: ApprovalRecord): Promise<void> {
    await this.kv.put(`a:${a.id}`, a, [`a-session:${a.sessionId}`]);
    if (a.status === "pending") await this.kv.put(`a-pending:${a.id}`, { id: a.id }, ["a-pending"]);
  }

  approval(id: string): Promise<ApprovalRecord | undefined> {
    return this.kv.get<ApprovalRecord>(`a:${id}`);
  }

  approvalForEvent(sessionId: string, eventId: string): Promise<ApprovalRecord | undefined> {
    return this.approval(stableId(sessionId, eventId));
  }

  async pendingApprovals(sessionId?: string): Promise<ApprovalRecord[]> {
    if (sessionId) return (await this.kv.list<ApprovalRecord>(`a-session:${sessionId}`)).filter((a) => a.status === "pending");
    const out: ApprovalRecord[] = [];
    for (const p of await this.kv.list<{ id: string }>("a-pending")) {
      const a = await this.approval(p.id);
      if (a && a.status === "pending") out.push(a);
      else await this.kv.del(`a-pending:${p.id}`);
    }
    return out;
  }

  async setApproval(id: string, patch: Partial<Pick<ApprovalRecord, "status" | "messageId">>): Promise<void> {
    const cur = await this.approval(id);
    if (!cur) return;
    await this.kv.put(`a:${id}`, { ...cur, ...patch }, [`a-session:${cur.sessionId}`]);
    if (patch.status && patch.status !== "pending") await this.kv.del(`a-pending:${id}`);
  }

  // ---- audit, misc ----------------------------------------------------------

  async audit(entry: {
    roomId?: string | null;
    threadId?: string | null;
    sessionId?: string | null;
    actor?: string | null;
    action: string;
    detail?: unknown;
  }): Promise<void> {
    const at = Date.now();
    let detail: unknown = entry.detail === undefined ? null : entry.detail;
    const json = JSON.stringify(detail);
    if (json && json.length > 4000) detail = json.slice(0, 4000);
    const rec: AuditEntry = {
      at,
      roomId: entry.roomId || null,
      threadId: entry.threadId || null,
      sessionId: entry.sessionId || null,
      actor: entry.actor || null,
      action: entry.action,
      detail,
    };
    const tags = [`audit-month:${monthKey(at)}`];
    if (rec.roomId) tags.push(`audit-room:${rec.roomId}`);
    await this.kv.put(`audit:${at}:${shortId(6)}`, rec, tags).catch(() => undefined);
  }

  async auditLog(opts: { roomId?: string; limit?: number } = {}): Promise<AuditEntry[]> {
    const limit = Math.min(opts.limit || 100, 1000);
    let rows: AuditEntry[];
    if (opts.roomId) rows = await this.kv.list<AuditEntry>(`audit-room:${opts.roomId}`);
    else {
      const now = new Date();
      const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
      rows = (await this.kv.list<AuditEntry>(`audit-month:${monthKey(now.getTime())}`)).concat(
        await this.kv.list<AuditEntry>(`audit-month:${monthKey(prev.getTime())}`),
      );
    }
    return rows.sort((a, b) => b.at - a.at).slice(0, limit);
  }

  /** Drop audit entries older than the given number of months. */
  async pruneAudit(keepMonths = 6, now = new Date()): Promise<void> {
    for (let i = keepMonths; i < keepMonths + 3; i++) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
      await this.kv.delTag(`audit-month:${monthKey(d.getTime())}`);
    }
  }

  get<T>(key: string): Promise<T | undefined> {
    return this.kv.get<T>(key);
  }

  put(key: string, value: unknown, tags?: string[]): Promise<void> {
    return this.kv.put(key, value, tags);
  }

  del(key: string): Promise<void> {
    return this.kv.del(key);
  }

  list<T>(tag: string): Promise<T[]> {
    return this.kv.list<T>(tag);
  }
}
