import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";

export type SessionKind = "channel" | "thread" | "dm";
export type SessionProfile = "router" | "worker";

export interface SessionRecord {
  id: string; // runtime (Managed Agents) session ID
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
  lastEventAt: string | null;
  costCents: number;
}

export interface ThreadState {
  key: string;
  muted: boolean;
  fast: boolean;
  title: string | null;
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

export function shortId(len = 6): string {
  return randomBytes(8).toString("base64url").replace(/[-_]/g, "").slice(0, len).toLowerCase();
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL,
  kind TEXT NOT NULL,
  profile TEXT NOT NULL,
  room_id TEXT NOT NULL,
  thread_id TEXT,
  status TEXT NOT NULL,
  title TEXT,
  model TEXT NOT NULL,
  fast INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  origin TEXT NOT NULL,
  config_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  last_event_at TEXT,
  cost_cents INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS sessions_key ON sessions(key, status);
CREATE INDEX IF NOT EXISTS sessions_room ON sessions(room_id);
CREATE TABLE IF NOT EXISTS processed_events (
  session_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  PRIMARY KEY (session_id, event_id)
);
CREATE TABLE IF NOT EXISTS threads (
  key TEXT PRIMARY KEY,
  muted INTEGER NOT NULL DEFAULT 0,
  fast INTEGER NOT NULL DEFAULT 0,
  title TEXT
);
CREATE TABLE IF NOT EXISTS channels (
  room_id TEXT PRIMARY KEY,
  participation TEXT,
  messages_since_post INTEGER NOT NULL DEFAULT 0,
  last_mention_at INTEGER,
  last_post_at INTEGER,
  intro_posted INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS posted_messages (
  msg_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  thread_id TEXT,
  kind TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS posted_by_session ON posted_messages(session_id, kind);
CREATE TABLE IF NOT EXISTS memory_stores (
  scope_key TEXT PRIMARY KEY,
  store_id TEXT NOT NULL,
  name TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS routines (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  room_id TEXT NOT NULL,
  thread_id TEXT,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  cron TEXT,
  timezone TEXT,
  watch_room_id TEXT,
  created_by TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  last_run_at INTEGER,
  next_run_at INTEGER,
  secret TEXT,
  report_in TEXT NOT NULL DEFAULT 'channel'
);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  session_id TEXT NOT NULL,
  event_id TEXT,
  room_id TEXT NOT NULL,
  thread_id TEXT,
  requested_by TEXT,
  summary TEXT NOT NULL,
  payload TEXT,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  message_id TEXT
);
CREATE TABLE IF NOT EXISTS usage_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  month TEXT NOT NULL,
  delta_cents INTEGER NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_month ON usage_ledger(month, room_id);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  room_id TEXT,
  thread_id TEXT,
  session_id TEXT,
  actor TEXT,
  action TEXT NOT NULL,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS audit_room ON audit(room_id, at);
CREATE TABLE IF NOT EXISTS uploaded_outputs (
  session_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  PRIMARY KEY (session_id, file_id)
);
CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

type Row = Record<string, any>;

function toSession(r: Row): SessionRecord {
  return {
    id: r.id,
    key: r.key,
    kind: r.kind,
    profile: r.profile,
    roomId: r.room_id,
    threadId: r.thread_id ?? null,
    status: r.status,
    title: r.title ?? null,
    model: r.model,
    fast: !!r.fast,
    createdBy: r.created_by ?? null,
    origin: r.origin,
    configHash: r.config_hash,
    createdAt: Number(r.created_at),
    lastActivityAt: Number(r.last_activity_at),
    lastEventAt: r.last_event_at ?? null,
    costCents: Number(r.cost_cents),
  };
}

function toRoutine(r: Row): RoutineRecord {
  return {
    id: r.id,
    kind: r.kind,
    roomId: r.room_id,
    threadId: r.thread_id ?? null,
    title: r.title,
    prompt: r.prompt,
    cron: r.cron ?? null,
    timezone: r.timezone ?? null,
    watchRoomId: r.watch_room_id ?? null,
    createdBy: r.created_by,
    enabled: !!r.enabled,
    createdAt: Number(r.created_at),
    lastRunAt: r.last_run_at == null ? null : Number(r.last_run_at),
    nextRunAt: r.next_run_at == null ? null : Number(r.next_run_at),
    secret: r.secret ?? null,
    reportIn: r.report_in,
  };
}

function toApproval(r: Row): ApprovalRecord {
  return {
    id: r.id,
    kind: r.kind,
    sessionId: r.session_id,
    eventId: r.event_id ?? null,
    roomId: r.room_id,
    threadId: r.thread_id ?? null,
    requestedBy: r.requested_by ?? null,
    summary: r.summary,
    payload: r.payload ?? null,
    status: r.status,
    createdAt: Number(r.created_at),
    messageId: r.message_id ?? null,
  };
}

export function monthKey(at = Date.now()): string {
  return new Date(at).toISOString().slice(0, 7);
}

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  // ---- sessions -------------------------------------------------------------

  insertSession(s: Omit<SessionRecord, "lastEventAt" | "costCents">): void {
    this.db
      .prepare(
        `INSERT INTO sessions (id, key, kind, profile, room_id, thread_id, status, title, model, fast, created_by, origin, config_hash, created_at, last_activity_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        s.id,
        s.key,
        s.kind,
        s.profile,
        s.roomId,
        s.threadId,
        s.status,
        s.title,
        s.model,
        s.fast ? 1 : 0,
        s.createdBy,
        s.origin,
        s.configHash,
        s.createdAt,
        s.lastActivityAt,
      );
  }

  activeSession(key: string): SessionRecord | undefined {
    const r = this.db
      .prepare(`SELECT * FROM sessions WHERE key = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1`)
      .get(key) as Row | undefined;
    return r ? toSession(r) : undefined;
  }

  session(id: string): SessionRecord | undefined {
    const r = this.db.prepare(`SELECT * FROM sessions WHERE id = ?`).get(id) as Row | undefined;
    return r ? toSession(r) : undefined;
  }

  activeSessions(): SessionRecord[] {
    return (this.db.prepare(`SELECT * FROM sessions WHERE status = 'active'`).all() as Row[]).map(toSession);
  }

  sessionsInRoom(roomId: string, limit = 20): SessionRecord[] {
    return (
      this.db
        .prepare(`SELECT * FROM sessions WHERE room_id = ? ORDER BY created_at DESC LIMIT ?`)
        .all(roomId, limit) as Row[]
    ).map(toSession);
  }

  activeThreadSessionsInRoom(roomId: string): SessionRecord[] {
    return (
      this.db
        .prepare(`SELECT * FROM sessions WHERE room_id = ? AND kind = 'thread' AND status = 'active' ORDER BY last_activity_at DESC LIMIT 20`)
        .all(roomId) as Row[]
    ).map(toSession);
  }

  lastSessionForKey(key: string): SessionRecord | undefined {
    const r = this.db.prepare(`SELECT * FROM sessions WHERE key = ? ORDER BY created_at DESC LIMIT 1`).get(key) as Row | undefined;
    return r ? toSession(r) : undefined;
  }

  closeSession(id: string): void {
    this.db.prepare(`UPDATE sessions SET status = 'closed' WHERE id = ?`).run(id);
  }

  touchSession(id: string, at = Date.now()): void {
    this.db.prepare(`UPDATE sessions SET last_activity_at = ? WHERE id = ?`).run(at, id);
  }

  setSessionTitle(id: string, title: string): void {
    this.db.prepare(`UPDATE sessions SET title = ? WHERE id = ?`).run(title, id);
  }

  setLastEventAt(id: string, at: string): void {
    this.db
      .prepare(`UPDATE sessions SET last_event_at = ? WHERE id = ? AND (last_event_at IS NULL OR last_event_at < ?)`)
      .run(at, id, at);
  }

  /** Record cumulative session cost; returns the delta that was added to the ledger. */
  recordSessionCost(id: string, cumulativeCents: number): number {
    const s = this.session(id);
    if (!s) return 0;
    const delta = cumulativeCents - s.costCents;
    if (delta <= 0) return 0;
    this.db.prepare(`UPDATE sessions SET cost_cents = ? WHERE id = ?`).run(cumulativeCents, id);
    this.db
      .prepare(`INSERT INTO usage_ledger (session_id, room_id, month, delta_cents, at) VALUES (?, ?, ?, ?, ?)`)
      .run(id, s.roomId, monthKey(), delta, Date.now());
    return delta;
  }

  monthSpendCents(roomId?: string, month = monthKey()): number {
    const r = (
      roomId
        ? this.db.prepare(`SELECT COALESCE(SUM(delta_cents), 0) AS c FROM usage_ledger WHERE month = ? AND room_id = ?`).get(month, roomId)
        : this.db.prepare(`SELECT COALESCE(SUM(delta_cents), 0) AS c FROM usage_ledger WHERE month = ?`).get(month)
    ) as Row;
    return Number(r.c);
  }

  spendByRoom(month = monthKey()): { roomId: string; cents: number }[] {
    return (
      this.db
        .prepare(`SELECT room_id, SUM(delta_cents) AS c FROM usage_ledger WHERE month = ? GROUP BY room_id ORDER BY c DESC`)
        .all(month) as Row[]
    ).map((r) => ({ roomId: r.room_id, cents: Number(r.c) }));
  }

  // ---- processed events -----------------------------------------------------

  isProcessed(sessionId: string, eventId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM processed_events WHERE session_id = ? AND event_id = ?`).get(sessionId, eventId);
  }

  markProcessed(sessionId: string, eventId: string): void {
    this.db.prepare(`INSERT OR IGNORE INTO processed_events (session_id, event_id) VALUES (?, ?)`).run(sessionId, eventId);
  }

  // ---- threads & channels ---------------------------------------------------

  thread(key: string): ThreadState {
    const r = this.db.prepare(`SELECT * FROM threads WHERE key = ?`).get(key) as Row | undefined;
    return r ? { key, muted: !!r.muted, fast: !!r.fast, title: r.title ?? null } : { key, muted: false, fast: false, title: null };
  }

  updateThread(key: string, patch: Partial<Omit<ThreadState, "key">>): void {
    const cur = this.thread(key);
    const next = { ...cur, ...patch };
    this.db
      .prepare(`INSERT INTO threads (key, muted, fast, title) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET muted = excluded.muted, fast = excluded.fast, title = excluded.title`)
      .run(key, next.muted ? 1 : 0, next.fast ? 1 : 0, next.title);
  }

  channel(roomId: string): ChannelState {
    const r = this.db.prepare(`SELECT * FROM channels WHERE room_id = ?`).get(roomId) as Row | undefined;
    return r
      ? {
          roomId,
          participation: r.participation ?? null,
          messagesSincePost: Number(r.messages_since_post),
          lastMentionAt: r.last_mention_at == null ? null : Number(r.last_mention_at),
          lastPostAt: r.last_post_at == null ? null : Number(r.last_post_at),
          introPosted: !!r.intro_posted,
        }
      : { roomId, participation: null, messagesSincePost: 0, lastMentionAt: null, lastPostAt: null, introPosted: false };
  }

  updateChannel(roomId: string, patch: Partial<Omit<ChannelState, "roomId">>): void {
    const next = { ...this.channel(roomId), ...patch };
    this.db
      .prepare(
        `INSERT INTO channels (room_id, participation, messages_since_post, last_mention_at, last_post_at, intro_posted) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(room_id) DO UPDATE SET participation = excluded.participation, messages_since_post = excluded.messages_since_post,
         last_mention_at = excluded.last_mention_at, last_post_at = excluded.last_post_at, intro_posted = excluded.intro_posted`,
      )
      .run(roomId, next.participation, next.messagesSincePost, next.lastMentionAt, next.lastPostAt, next.introPosted ? 1 : 0);
  }

  // ---- posted messages ------------------------------------------------------

  recordPosted(p: Omit<PostedMessage, "createdAt">): void {
    this.db
      .prepare(`INSERT OR REPLACE INTO posted_messages (msg_id, session_id, room_id, thread_id, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(p.msgId, p.sessionId, p.roomId, p.threadId, p.kind, Date.now());
  }

  posted(msgId: string): PostedMessage | undefined {
    const r = this.db.prepare(`SELECT * FROM posted_messages WHERE msg_id = ?`).get(msgId) as Row | undefined;
    return r
      ? { msgId: r.msg_id, sessionId: r.session_id, roomId: r.room_id, threadId: r.thread_id ?? null, kind: r.kind, createdAt: Number(r.created_at) }
      : undefined;
  }

  hasPostedInThread(roomId: string, threadId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM posted_messages WHERE room_id = ? AND thread_id = ? LIMIT 1`).get(roomId, threadId);
  }

  // ---- memory stores --------------------------------------------------------

  memoryStore(scopeKey: string): { storeId: string; name: string } | undefined {
    const r = this.db.prepare(`SELECT * FROM memory_stores WHERE scope_key = ?`).get(scopeKey) as Row | undefined;
    return r ? { storeId: r.store_id, name: r.name } : undefined;
  }

  saveMemoryStore(scopeKey: string, storeId: string, name: string): void {
    this.db.prepare(`INSERT OR REPLACE INTO memory_stores (scope_key, store_id, name) VALUES (?, ?, ?)`).run(scopeKey, storeId, name);
  }

  memoryStores(): { scopeKey: string; storeId: string; name: string }[] {
    return (this.db.prepare(`SELECT * FROM memory_stores`).all() as Row[]).map((r) => ({ scopeKey: r.scope_key, storeId: r.store_id, name: r.name }));
  }

  // ---- routines -------------------------------------------------------------

  insertRoutine(r: RoutineRecord): void {
    this.db
      .prepare(
        `INSERT INTO routines (id, kind, room_id, thread_id, title, prompt, cron, timezone, watch_room_id, created_by, enabled, created_at, last_run_at, next_run_at, secret, report_in)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.id,
        r.kind,
        r.roomId,
        r.threadId,
        r.title,
        r.prompt,
        r.cron,
        r.timezone,
        r.watchRoomId,
        r.createdBy,
        r.enabled ? 1 : 0,
        r.createdAt,
        r.lastRunAt,
        r.nextRunAt,
        r.secret,
        r.reportIn,
      );
  }

  routine(id: string): RoutineRecord | undefined {
    const r = this.db.prepare(`SELECT * FROM routines WHERE id = ?`).get(id) as Row | undefined;
    return r ? toRoutine(r) : undefined;
  }

  routinesInRoom(roomId: string): RoutineRecord[] {
    return (this.db.prepare(`SELECT * FROM routines WHERE room_id = ? ORDER BY created_at`).all(roomId) as Row[]).map(toRoutine);
  }

  allRoutines(): RoutineRecord[] {
    return (this.db.prepare(`SELECT * FROM routines ORDER BY created_at`).all() as Row[]).map(toRoutine);
  }

  dueRoutines(now = Date.now()): RoutineRecord[] {
    return (
      this.db
        .prepare(`SELECT * FROM routines WHERE enabled = 1 AND kind = 'schedule' AND next_run_at IS NOT NULL AND next_run_at <= ?`)
        .all(now) as Row[]
    ).map(toRoutine);
  }

  followsOf(watchRoomId: string): RoutineRecord[] {
    return (
      this.db.prepare(`SELECT * FROM routines WHERE enabled = 1 AND kind = 'follow' AND watch_room_id = ?`).all(watchRoomId) as Row[]
    ).map(toRoutine);
  }

  updateRoutine(id: string, patch: Partial<RoutineRecord>): void {
    const cur = this.routine(id);
    if (!cur) return;
    const n = { ...cur, ...patch };
    this.db
      .prepare(
        `UPDATE routines SET title = ?, prompt = ?, cron = ?, timezone = ?, enabled = ?, last_run_at = ?, next_run_at = ?, report_in = ? WHERE id = ?`,
      )
      .run(n.title, n.prompt, n.cron, n.timezone, n.enabled ? 1 : 0, n.lastRunAt, n.nextRunAt, n.reportIn, id);
  }

  deleteRoutine(id: string): void {
    this.db.prepare(`DELETE FROM routines WHERE id = ?`).run(id);
  }

  // ---- approvals ------------------------------------------------------------

  insertApproval(a: ApprovalRecord): void {
    this.db
      .prepare(
        `INSERT INTO approvals (id, kind, session_id, event_id, room_id, thread_id, requested_by, summary, payload, status, created_at, message_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(a.id, a.kind, a.sessionId, a.eventId, a.roomId, a.threadId, a.requestedBy, a.summary, a.payload, a.status, a.createdAt, a.messageId);
  }

  approval(id: string): ApprovalRecord | undefined {
    const r = this.db.prepare(`SELECT * FROM approvals WHERE id = ?`).get(id) as Row | undefined;
    return r ? toApproval(r) : undefined;
  }

  approvalForEvent(sessionId: string, eventId: string): ApprovalRecord | undefined {
    const r = this.db.prepare(`SELECT * FROM approvals WHERE session_id = ? AND event_id = ?`).get(sessionId, eventId) as Row | undefined;
    return r ? toApproval(r) : undefined;
  }

  pendingApprovals(sessionId?: string): ApprovalRecord[] {
    const rows = sessionId
      ? this.db.prepare(`SELECT * FROM approvals WHERE status = 'pending' AND session_id = ?`).all(sessionId)
      : this.db.prepare(`SELECT * FROM approvals WHERE status = 'pending'`).all();
    return (rows as Row[]).map(toApproval);
  }

  setApprovalStatus(id: string, status: ApprovalRecord["status"], messageId?: string): void {
    if (messageId) this.db.prepare(`UPDATE approvals SET status = ?, message_id = ? WHERE id = ?`).run(status, messageId, id);
    else this.db.prepare(`UPDATE approvals SET status = ? WHERE id = ?`).run(status, id);
  }

  // ---- outputs, audit, kv ---------------------------------------------------

  isOutputUploaded(sessionId: string, fileId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM uploaded_outputs WHERE session_id = ? AND file_id = ?`).get(sessionId, fileId);
  }

  markOutputUploaded(sessionId: string, fileId: string): void {
    this.db.prepare(`INSERT OR IGNORE INTO uploaded_outputs (session_id, file_id) VALUES (?, ?)`).run(sessionId, fileId);
  }

  audit(entry: { roomId?: string | null; threadId?: string | null; sessionId?: string | null; actor?: string | null; action: string; detail?: unknown }): void {
    this.db
      .prepare(`INSERT INTO audit (at, room_id, thread_id, session_id, actor, action, detail) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(
        Date.now(),
        entry.roomId ?? null,
        entry.threadId ?? null,
        entry.sessionId ?? null,
        entry.actor ?? null,
        entry.action,
        entry.detail === undefined ? null : JSON.stringify(entry.detail).slice(0, 4000),
      );
  }

  auditLog(opts: { roomId?: string; limit?: number; before?: number } = {}): Row[] {
    const limit = Math.min(opts.limit ?? 100, 1000);
    const before = opts.before ?? Number.MAX_SAFE_INTEGER;
    const rows = opts.roomId
      ? this.db.prepare(`SELECT * FROM audit WHERE room_id = ? AND at < ? ORDER BY at DESC LIMIT ?`).all(opts.roomId, before, limit)
      : this.db.prepare(`SELECT * FROM audit WHERE at < ? ORDER BY at DESC LIMIT ?`).all(before, limit);
    return (rows as Row[]).map((r) => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null }));
  }

  kvGet(key: string): string | undefined {
    const r = this.db.prepare(`SELECT value FROM kv WHERE key = ?`).get(key) as Row | undefined;
    return r?.value;
  }

  kvSet(key: string, value: string): void {
    this.db.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)`).run(key, value);
  }
}
