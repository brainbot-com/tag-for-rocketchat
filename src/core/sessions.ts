import { resolveSettings, type EffectiveSettings } from "../config.js";
import type { ApprovalRecord, SessionKind, SessionRecord } from "../store/db.js";
import type { RepositoryAttachment, SessionSpec } from "../runtime/types.js";
import type { Core } from "./context.js";
import type { RoomInfo } from "./chat.js";
import { planMemory } from "./memory.js";
import { SessionPump, type Inbound } from "./pump.js";
import { formatUsd } from "./format.js";
import { log } from "../log.js";

export type { Inbound, InboundFile } from "./pump.js";

export interface StartOptions {
  kind: SessionKind;
  room: RoomInfo;
  threadId: string | null;
  /** Username of the person the session works for. */
  createdBy: string | null;
  /** mention | thread_per_message | dm | routine:<id> | restart | fast | crosspost ... */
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

/** Creates, resumes, replaces and closes agent sessions; owns one pump per open session. */
export class SessionManager {
  private pumps = new Map<string, SessionPump>();
  private core!: Core;

  attach(core: Core): void {
    this.core = core;
  }

  settingsFor(room: RoomInfo): EffectiveSettings {
    return resolveSettings(this.core.config, { id: room.id, name: room.name, type: room.type, isGroupDm: room.isGroupDm });
  }

  pump(rec: SessionRecord): SessionPump {
    let p = this.pumps.get(rec.id);
    if (!p) {
      p = new SessionPump(this.core, rec);
      this.pumps.set(rec.id, p);
    }
    return p;
  }

  existingPump(sessionId: string): SessionPump | undefined {
    return this.pumps.get(sessionId);
  }

  active(kind: SessionKind, roomId: string, threadId: string | null): SessionRecord | undefined {
    return this.core.store.activeSession(sessionKey(kind, roomId, threadId));
  }

  /** A channel session is replaced after it idles, ages out, or the channel's configuration changed. */
  isStale(rec: SessionRecord, settings: EffectiveSettings, now = Date.now()): boolean {
    const s = this.core.config.sessions;
    return (
      now - rec.lastActivityAt > s.channelSessionIdleMinutes * 60_000 ||
      now - rec.createdAt > s.channelSessionMaxAgeHours * 3_600_000 ||
      rec.configHash !== settings.hash
    );
  }

  /** The active session for this place, or a new one. */
  async ensure(opts: StartOptions): Promise<{ session: SessionRecord; created: boolean }> {
    const existing = this.active(opts.kind, opts.room.id, opts.threadId);
    if (existing) {
      const busy = this.pumps.get(existing.id)?.busy ?? false;
      if (opts.kind === "channel" && !busy && this.isStale(existing, this.settingsFor(opts.room))) {
        await this.close(existing, "channel session refreshed", { archive: this.core.config.sessions.archiveOnRestart });
      } else {
        return { session: existing, created: false };
      }
    }
    return { session: await this.start(opts), created: true };
  }

  async start(opts: StartOptions): Promise<SessionRecord> {
    const { store, runtime, config } = this.core;
    const key = sessionKey(opts.kind, opts.room.id, opts.threadId);
    const previous = store.activeSession(key);
    if (previous) await this.close(previous, "replaced", { archive: config.sessions.archiveOnRestart });

    const settings = this.settingsFor(opts.room);
    const memory = await planMemory(store, runtime, opts.room);
    const profile = opts.kind === "channel" ? "router" : "worker";
    const worker = profile === "worker";
    const fast = worker && !!opts.fast && settings.allowFastMode;
    const where = opts.threadId ? `${opts.room.label} thread ${opts.threadId}` : opts.room.label;
    const spec: SessionSpec = {
      profile,
      title: `${worker ? (opts.title ?? "task") : "channel"} · ${where}`,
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
      repositories: worker ? this.repositories(settings) : [],
      memory: memory.attachments,
      budgetCents: settings.sessionBudgetUsd ? Math.round(settings.sessionBudgetUsd * 100) : undefined,
      metadata: {
        source: "rocketchat",
        room_id: opts.room.id,
        thread_id: opts.threadId ?? "",
        key,
        origin: opts.origin.slice(0, 200),
        created_by: opts.createdBy ?? "",
      },
    };
    const id = await runtime.createSession(spec);
    const now = Date.now();
    store.insertSession({
      id,
      key,
      kind: opts.kind,
      profile,
      roomId: opts.room.id,
      threadId: opts.threadId,
      status: "active",
      title: opts.title ?? null,
      model: settings.model,
      fast,
      createdBy: opts.createdBy,
      origin: opts.origin,
      configHash: settings.hash,
      createdAt: now,
      lastActivityAt: now,
    });
    store.audit({
      roomId: opts.room.id,
      threadId: opts.threadId,
      sessionId: id,
      actor: opts.createdBy,
      action: "session.start",
      detail: { kind: opts.kind, origin: opts.origin, model: settings.model, fast, trace: runtime.traceUrl(id) },
    });
    const rec = store.session(id)!;
    const pump = this.pump(rec);
    pump.setContext(this.contextText(rec, opts.room, settings, memory.description));
    await pump.open();
    return rec;
  }

  /** Hand a message to a session (opening its stream first). */
  async deliver(rec: SessionRecord, inbound: Inbound): Promise<void> {
    const pump = this.pump(rec);
    await pump.open();
    if (!inbound.quiet) this.core.store.touchSession(rec.id);
    await pump.deliver(inbound);
  }

  async stop(rec: SessionRecord, by: string): Promise<boolean> {
    const pump = this.pumps.get(rec.id);
    const pending = this.core.store.pendingApprovals(rec.id);
    for (const a of pending) await this.resolveApproval(a, "denied", by, "Stopped before approval.");
    if (!pump) return pending.length > 0;
    return (await pump.interrupt(by)) || pending.length > 0;
  }

  async close(rec: SessionRecord, reason: string, opts: { archive?: boolean } = {}): Promise<void> {
    const { store, runtime } = this.core;
    store.closeSession(rec.id);
    store.audit({ roomId: rec.roomId, threadId: rec.threadId, sessionId: rec.id, action: "session.close", detail: { reason } });
    for (const a of store.pendingApprovals(rec.id)) store.setApprovalStatus(a.id, "expired");
    const pump = this.pumps.get(rec.id);
    this.pumps.delete(rec.id);
    pump?.shutdown();
    if (opts.archive) {
      runtime.archive(rec.id).catch((err) => log.warn("archive failed", { session: rec.id, err: String(err) }));
    }
  }

  forget(sessionId: string): void {
    this.pumps.delete(sessionId);
  }

  /** On startup: reopen recently active sessions so events missed while down are handled. */
  async resume(): Promise<void> {
    const cutoff = Date.now() - 24 * 3_600_000;
    for (const rec of this.core.store.activeSessions()) {
      if (rec.lastActivityAt < cutoff) continue;
      try {
        await this.pump(rec).open();
      } catch (err) {
        log.warn("resume failed", { session: rec.id, err: String(err) });
      }
    }
  }

  /** Settle an approval (tool permission or cross-channel post). */
  async resolveApproval(a: ApprovalRecord, decision: "approved" | "denied" | "expired", by?: string, note?: string): Promise<boolean> {
    const { store, chat } = this.core;
    const fresh = store.approval(a.id);
    if (!fresh || fresh.status !== "pending") return false;
    store.setApprovalStatus(a.id, decision);
    store.audit({ roomId: a.roomId, threadId: a.threadId, sessionId: a.sessionId, actor: by ?? null, action: `approval.${decision}`, detail: { id: a.id, kind: a.kind, summary: a.summary } });
    const line =
      decision === "approved"
        ? `:white_check_mark: Approved by @${by}`
        : decision === "denied"
          ? `:no_entry_sign: Denied${by ? ` by @${by}` : ""}${note ? `: ${note}` : ""}`
          : ":hourglass: Expired without a decision.";
    if (a.messageId) {
      await chat.update(a.roomId, a.messageId, `${a.summary}\n${line}`).catch((err) => log.debug("approval update failed", String(err)));
    }
    const rec = store.session(a.sessionId);
    if (!rec || rec.status !== "active" || !a.eventId) return true;
    const pump = this.pump(rec);
    await pump.open();
    if (a.kind === "tool") {
      await pump.confirm(
        a.eventId,
        decision === "approved" ? "allow" : "deny",
        decision === "approved" ? undefined : decision === "expired" ? "Nobody approved this in time." : `Denied by @${by}${note ? `: ${note}` : ""}`,
      );
    } else {
      const result = await this.core.tools.finishCrosspost(fresh, decision, by);
      await pump.respondTool(a.eventId, result);
    }
    return true;
  }

  /** Expire approvals nobody answered. */
  async sweepApprovals(): Promise<void> {
    const limit = Date.now() - this.core.config.sessions.approvalTimeoutMinutes * 60_000;
    for (const a of this.core.store.pendingApprovals()) {
      if (a.createdAt < limit) await this.resolveApproval(a, "expired");
    }
  }

  private repositories(settings: EffectiveSettings): RepositoryAttachment[] {
    const out: RepositoryAttachment[] = [];
    for (const r of settings.repositories) {
      const token = process.env[r.tokenEnv];
      if (!token) {
        log.warn("repository token missing, not mounting", { url: r.url, env: r.tokenEnv });
        continue;
      }
      out.push({ url: r.url, token, branch: r.branch, mountPath: r.mountPath });
    }
    return out;
  }

  contextText(rec: SessionRecord, room: RoomInfo, settings: EffectiveSettings, memory: string[]): string {
    const { chat, store } = this.core;
    const lines: string[] = ["Context for this conversation, from the Rocket.Chat bridge:"];
    lines.push(`- Server: ${chat.baseUrl} (Rocket.Chat). Your username is @${chat.botUsername}.`);
    const place =
      rec.kind === "channel"
        ? `${room.label} (${roomKind(room)}), channel-level session: you see top-level messages here`
        : rec.threadId
          ? `the thread under message ${rec.threadId} in ${room.label} (${roomKind(room)})`
          : `${room.label} (${roomKind(room)})`;
    lines.push(`- Place: ${place}. Room ID: ${room.id}.`);
    if (rec.createdBy) lines.push(`- Started for @${rec.createdBy} (${rec.origin}).`);
    if (rec.kind === "channel") {
      const mode = store.channel(room.id).participation ?? settings.participation;
      lines.push(`- Participation mode: ${mode}.`);
    }
    if (rec.profile === "worker") {
      lines.push(
        `- Connectors: ${settings.mcpServers.length ? settings.mcpServers.map((m) => `${m.name} (${m.permission === "always_ask" ? "each call needs approval in the thread" : "no approval needed"})`).join(", ") : "none configured for this room"}.`,
      );
      const repos = settings.repositories.filter((r) => process.env[r.tokenEnv]);
      lines.push(`- Repositories: ${repos.length ? repos.map((r) => `${r.url}${r.mountPath ? ` at ${r.mountPath}` : ""}`).join(", ") : "none mounted"}.`);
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
