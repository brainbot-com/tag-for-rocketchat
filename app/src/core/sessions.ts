import { resolveSettings, type EffectiveSettings } from "../config/config";
import type { RoomInfo } from "../ports";
import type { ApprovalRecord, SessionKind, SessionRecord } from "../store";
import { RuntimeError, type SessionSpec } from "../runtime/types";
import type { Core } from "./core";
import { planMemory } from "./memory";
import { SessionPump, type Inbound } from "./pump";
import { formatUsd } from "./format";
import { canUse, type Actor } from "./access";
import { shared, sleep, withLock } from "./shared";

export interface StartOptions {
  kind: SessionKind;
  room: RoomInfo;
  threadId: string | null;
  /** Username of the person the session works for. */
  createdBy: string | null;
  /** mention | thread_per_message | dm | routine:<id> | fork | ask ... */
  origin: string;
  title?: string | null;
  fast?: boolean;
}

export function sessionKey(kind: SessionKind, roomId: string, threadId: string | null): string {
  if (kind === "channel") return `ch:${roomId}`;
  if (kind === "dm" && !threadId) return `dm:${roomId}`;
  return `th:${roomId}:${threadId}`;
}

function roomKind(room: RoomInfo): string {
  if (room.type === "c") return "public channel";
  if (room.type === "p") return "private channel";
  if (room.isGroupDm) return "group direct message";
  if (room.type === "d") return "direct message";
  return "livechat room";
}

/** Creates, resumes, replaces and closes agent sessions, and drives their event pumps. */
export class SessionManager {
  constructor(private readonly core: Core) {}

  settingsFor(room: RoomInfo): EffectiveSettings {
    return resolveSettings(this.core.config, { id: room.id, name: room.name, type: room.type, isGroupDm: room.isGroupDm });
  }

  pump(rec: SessionRecord): SessionPump {
    return new SessionPump(this.core, rec);
  }

  active(kind: SessionKind, roomId: string, threadId: string | null): Promise<SessionRecord | undefined> {
    return this.core.store.activeSession(sessionKey(kind, roomId, threadId));
  }

  /** A channel session is replaced after it idles, ages out, or the channel's configuration changed. */
  isStale(rec: SessionRecord, settings: EffectiveSettings, now = Date.now()): boolean {
    const s = this.core.config.sessions;
    return (
      now - rec.lastActivityAt > s.channelSessionIdleMinutes * 60000 ||
      now - rec.createdAt > s.channelSessionMaxAgeHours * 3600000 ||
      rec.configHash !== settings.hash
    );
  }

  /** The active session for this place, or a new one. */
  async ensure(opts: StartOptions): Promise<{ session: SessionRecord; created: boolean }> {
    const key = sessionKey(opts.kind, opts.room.id, opts.threadId);
    return withLock(`key:${key}`, async () => {
      const existing = await this.core.store.activeSession(key);
      if (existing) {
        if (opts.kind === "channel") {
          const state = await SessionPump.loadState(this.core, existing.id);
          const busy = state.running || state.blockedOn.length > 0;
          if (!busy && this.isStale(existing, this.settingsFor(opts.room))) {
            await this.close(existing, "channel session refreshed", { archive: this.core.config.sessions.archiveOnRestart });
            return { session: await this.create(opts), created: true };
          }
        }
        return { session: existing, created: false };
      }
      return { session: await this.create(opts), created: true };
    });
  }

  /** Start a new session for a place, replacing any active one. */
  async start(opts: StartOptions): Promise<SessionRecord> {
    const key = sessionKey(opts.kind, opts.room.id, opts.threadId);
    return withLock(`key:${key}`, async () => {
      const previous = await this.core.store.activeSession(key);
      if (previous) await this.close(previous, "replaced", { archive: this.core.config.sessions.archiveOnRestart });
      return this.create(opts);
    });
  }

  private async create(opts: StartOptions): Promise<SessionRecord> {
    const { store, runtime } = this.core;
    const key = sessionKey(opts.kind, opts.room.id, opts.threadId);
    const settings = this.settingsFor(opts.room);
    const memory = await planMemory(store, runtime, opts.room);
    const profile = opts.kind === "channel" ? "router" : "worker";
    const worker = profile === "worker";
    const fast = worker && !!opts.fast && settings.allowFastMode;
    const where = opts.threadId ? `${opts.room.label} thread ${opts.threadId}` : opts.room.label;
    const spec: SessionSpec = {
      profile,
      title: `${worker ? opts.title || "task" : "channel"} · ${where}`,
      model: settings.model,
      effort: worker ? settings.effort : settings.routerEffort,
      fast,
      environmentId: settings.environmentId,
      mcpServers: worker ? settings.mcpServers : [],
      skills: worker ? settings.skills : [],
      webSearch: worker && settings.webSearch,
      webFetch: worker && settings.webFetch,
      webAllowedDomains: settings.webAllowedDomains,
      vaultIds: worker ? settings.vaultIds : [],
      repositories: worker ? settings.repositories.map((r) => ({ url: r.url, token: r.token, branch: r.branch, mountPath: r.mountPath })) : [],
      memory: memory.attachments,
      budgetCents: settings.sessionBudgetUsd ? Math.round(settings.sessionBudgetUsd * 100) : undefined,
      metadata: {
        source: "rocketchat",
        room_id: opts.room.id,
        thread_id: opts.threadId || "",
        key,
        origin: opts.origin.slice(0, 200),
        created_by: opts.createdBy || "",
      },
    };
    const id = await runtime.createSession(spec);
    const now = Date.now();
    const rec: SessionRecord = {
      id,
      key,
      kind: opts.kind,
      profile,
      roomId: opts.room.id,
      threadId: opts.threadId,
      status: "active",
      title: opts.title || null,
      model: settings.model,
      fast,
      createdBy: opts.createdBy,
      origin: opts.origin,
      configHash: settings.hash,
      createdAt: now,
      lastActivityAt: now,
      costCents: 0,
    };
    await store.insertSession(rec);
    await store.audit({
      roomId: opts.room.id,
      threadId: opts.threadId,
      sessionId: id,
      actor: opts.createdBy,
      action: "session.start",
      detail: { kind: opts.kind, origin: opts.origin, model: settings.model, fast, trace: runtime.traceUrl(id) },
    });
    const pump = this.pump(rec);
    const context = await this.contextText(rec, opts.room, settings, memory.description);
    await pump.locked(async () => pump.setContext(context));
    return rec;
  }

  /** Hand a message to a session. */
  async deliver(rec: SessionRecord, inbound: Inbound): Promise<void> {
    const pump = this.pump(rec);
    await pump.locked(() => pump.deliver(inbound));
    if (!inbound.quiet) await this.core.store.touchSession(rec.id);
  }

  /** Interrupt the current turn and deny pending approvals. */
  async stop(rec: SessionRecord, by: string): Promise<boolean> {
    const pending = await this.core.store.pendingApprovals(rec.id);
    for (const a of pending) await this.resolveApproval(a, "denied", by, "Stopped before approval.");
    const pump = this.pump(rec);
    const interrupted = await pump.locked(() => pump.interrupt(by));
    return interrupted || pending.length > 0;
  }

  async close(rec: SessionRecord, reason: string, opts: { archive?: boolean } = {}): Promise<void> {
    const { store, runtime, chat, log } = this.core;
    await store.closeSession(rec.id);
    await store.del(`pump-active:${rec.id}`);
    delete shared.pollTimes[rec.id];
    await store.audit({ roomId: rec.roomId, threadId: rec.threadId, sessionId: rec.id, action: "session.close", detail: { reason } });
    for (const a of await store.pendingApprovals(rec.id)) {
      await store.setApproval(a.id, { status: "expired" });
      if (a.messageId) await chat.update(a.roomId, a.messageId, `${a.summary}\n:hourglass: Closed without a decision.`, []).catch(() => undefined);
    }
    if (opts.archive) {
      await runtime.archive(rec.id).catch((err) => log.warn("archive failed", rec.id, String(err)));
    }
  }

  /** Settle an approval (tool permission or cross-channel post). */
  async resolveApproval(a: ApprovalRecord, decision: "approved" | "denied" | "expired", by?: string, note?: string): Promise<boolean> {
    const { store, chat, log } = this.core;
    const fresh = await store.approval(a.id);
    if (!fresh || fresh.status !== "pending") return false;
    await store.setApproval(a.id, { status: decision });
    await store.audit({
      roomId: a.roomId,
      threadId: a.threadId,
      sessionId: a.sessionId,
      actor: by || null,
      action: `approval.${decision}`,
      detail: { id: a.id, kind: a.kind, summary: a.summary },
    });
    const line =
      decision === "approved"
        ? `:white_check_mark: Approved by @${by}`
        : decision === "denied"
          ? `:no_entry_sign: Denied${by ? ` by @${by}` : ""}${note ? `: ${note}` : ""}`
          : ":hourglass: Expired without a decision.";
    if (fresh.messageId) {
      await chat.update(a.roomId, fresh.messageId, `${a.summary}\n${line}`, []).catch((err) => log.debug("approval update failed", String(err)));
    }
    const rec = await store.session(a.sessionId);
    if (!rec || rec.status !== "active" || !a.eventId) return true;
    const pump = this.pump(rec);
    if (a.kind === "tool") {
      const deny = decision === "approved" ? undefined : decision === "expired" ? "Nobody approved this in time." : `Denied by @${by}${note ? `: ${note}` : ""}`;
      await pump.locked(() => pump.confirm(a.eventId!, decision === "approved" ? "allow" : "deny", deny));
    } else {
      const result = await this.core.tools.finishCrosspost(fresh, decision, by);
      await pump.locked(() => pump.respondTool(a.eventId!, result));
    }
    return true;
  }

  /**
   * A person answers an approval request (button or command). Checks who may answer:
   * cross-channel posts from a DM and, when approvals are set to "requester", every
   * request can only be answered by the person the session works for.
   */
  async decide(id: string, approve: boolean, actor: Actor, roomId: string | null, note?: string): Promise<{ ok: boolean; message: string }> {
    const a = await this.core.store.approval(id);
    if (!a || (roomId && a.roomId !== roomId)) return { ok: false, message: `No approval request \`${id}\` in this room.` };
    if (a.status !== "pending") return { ok: false, message: `Request \`${id}\` was already ${a.status}.` };
    const requesterOnly = a.kind === "crosspost" || this.core.config.access.approvals === "requester";
    if (requesterOnly && a.requestedBy && a.requestedBy !== actor.username) return { ok: false, message: `Only @${a.requestedBy} can answer this request.` };
    const access = await canUse(this.core.config, this.core.chat, actor);
    if (!access.ok) return { ok: false, message: "You don't have access to Claude on this server, so you can't answer this request." };
    const done = await this.resolveApproval(a, approve ? "approved" : "denied", actor.username, note);
    if (!done) return { ok: false, message: `Request \`${id}\` was already answered.` };
    return { ok: true, message: approve ? `Approved \`${id}\`.` : `Denied \`${id}\`.` };
  }

  /** Expire approvals nobody answered. */
  async sweepApprovals(): Promise<void> {
    const limit = Date.now() - this.core.config.sessions.approvalTimeoutMinutes * 60000;
    for (const a of await this.core.store.pendingApprovals()) {
      if (a.createdAt < limit) await this.resolveApproval(a, "expired");
    }
  }

  // ------------------------------------------------------------------ the pump loop

  /**
   * Poll every session with work in flight until the budget runs out. Runs inside a
   * scheduler job; only one loop runs per process at a time.
   */
  async pumpAll(budgetMs = 20000): Promise<void> {
    const start = Date.now();
    if (shared.pumpLoopUntil > start) return;
    const until = start + budgetMs;
    shared.pumpLoopUntil = until;
    let remaining = 0;
    try {
      while (Date.now() < until - 300) {
        const ids = (await this.core.store.list<{ id: string }>("pump-active")).map((x) => x.id);
        remaining = ids.length;
        if (!ids.length) break;
        const now = Date.now();
        const due = ids.filter((id) => {
          const t = shared.pollTimes[id];
          return !t || t.next <= now;
        });
        await Promise.all(due.map((id) => this.pollOne(id)));
        let wait = 1000;
        for (const id of ids) {
          const t = shared.pollTimes[id];
          if (t) wait = Math.min(wait, Math.max(100, t.next - Date.now()));
        }
        if (Date.now() + wait >= until - 300) break;
        await sleep(wait);
      }
    } finally {
      shared.pumpLoopUntil = 0;
    }
    if (remaining > 0) await this.core.scheduler.kickPump().catch(() => undefined);
  }

  /** Poll every session with work in flight once, ignoring pacing. Returns how many were polled. */
  async pollAllOnce(): Promise<number> {
    const ids = (await this.core.store.list<{ id: string }>("pump-active")).map((x) => x.id);
    await Promise.all(ids.map((id) => this.pollOne(id)));
    return ids.length;
  }

  private async pollOne(id: string): Promise<void> {
    const { store, log } = this.core;
    const rec = await store.session(id);
    if (!rec || rec.status !== "active") {
      await store.del(`pump-active:${id}`);
      delete shared.pollTimes[id];
      return;
    }
    const pump = this.pump(rec);
    try {
      await pump.locked(async () => {
        const keep = await pump.poll();
        if (!keep) await pump.setActive(false);
        else {
          const t = shared.pollTimes[id] || { next: 0, since: Date.now() };
          const age = Date.now() - t.since;
          const interval = age < 60000 ? 1000 : age < 300000 ? 2000 : 4000;
          shared.pollTimes[id] = { since: t.since, next: Date.now() + interval };
        }
      });
    } catch (err) {
      if (err instanceof RuntimeError && err.status === 404) {
        log.warn("session no longer exists, closing", id);
        await this.close(rec, "missing on the Claude side");
        return;
      }
      log.warn("poll failed", id, String(err));
      const t = shared.pollTimes[id] || { next: 0, since: Date.now() };
      shared.pollTimes[id] = { since: t.since, next: Date.now() + 5000 };
    }
  }

  // ------------------------------------------------------------------ context

  async contextText(rec: SessionRecord, room: RoomInfo, settings: EffectiveSettings, memory: string[]): Promise<string> {
    const { chat, store } = this.core;
    const lines: string[] = ["Context for this conversation, from the Rocket.Chat app:"];
    lines.push(`- Server: ${await chat.siteUrl()} (Rocket.Chat). Your username is @${chat.bot.username}.`);
    const place =
      rec.kind === "channel"
        ? `${room.label} (${roomKind(room)}), channel-level session: you see top-level messages here`
        : rec.threadId
          ? `the thread under message ${rec.threadId} in ${room.label} (${roomKind(room)})`
          : `${room.label} (${roomKind(room)})`;
    lines.push(`- Place: ${place}. Room ID: ${room.id}.`);
    if (rec.createdBy) lines.push(`- Started for @${rec.createdBy} (${rec.origin}).`);
    if (rec.kind === "channel") {
      const mode = (await store.channel(room.id)).participation || settings.participation;
      lines.push(`- Participation mode: ${mode}.`);
    }
    if (rec.profile === "worker") {
      lines.push(
        `- Connectors: ${
          settings.mcpServers.length
            ? settings.mcpServers.map((m) => `${m.name} (${m.permission === "always_ask" ? "each call needs approval in the thread" : "no approval needed"})`).join(", ")
            : "none configured for this room"
        }.`,
      );
      lines.push(
        `- Repositories: ${settings.repositories.length ? settings.repositories.map((r) => `${r.url}${r.mountPath ? ` at ${r.mountPath}` : ""}`).join(", ") : "none mounted"}.`,
      );
      const web = [settings.webSearch ? "web search" : "", settings.webFetch ? "web fetch" : ""].filter(Boolean);
      lines.push(
        `- Web: ${web.length ? web.join(" and ") + (settings.webAllowedDomains.length ? ` (only ${settings.webAllowedDomains.join(", ")})` : "") : "no web tools in this room"}.`,
      );
      if (rec.fast) lines.push("- Fast mode is on for this thread.");
    }
    if (memory.length) lines.push("- Memory mounts:", ...memory.map((m) => `  - ${m}`));
    if (settings.sessionBudgetUsd) lines.push(`- Budget for this session: ${formatUsd(settings.sessionBudgetUsd * 100)}.`);
    if (settings.instructions.length) lines.push("", "Instructions an admin set for this room:", ...settings.instructions);
    lines.push("", `Session started ${new Date().toISOString()}.`);
    return lines.join("\n");
  }
}
