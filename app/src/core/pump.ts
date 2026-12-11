import type { RoomInfo } from "../ports";
import type { SessionRecord } from "../store";
import { shortId, stableId } from "../store";
import { eventTime, supportsSystemMessages, type ContentBlock, type OutboundEvent, type RuntimeEvent } from "../runtime/types";
import type { Core } from "./core";
import type { InboundFile } from "./inbound";
import { footer, formatUsd, renderChecklist, splitMessage, truncate, type ChecklistItem } from "./format";
import { approvalBlocks, stopBlocks } from "./ui";
import { shared, withLock } from "./shared";

export interface Inbound {
  text: string;
  files?: InboundFile[];
  /** Router sessions: IDs of messages in this batch that @-mentioned Claude. */
  mentionIds?: string[];
  /** Deliver as a context note (system message) rather than a new request, when the model allows it. */
  note?: boolean;
  /** Username of the person whose message this is. */
  author?: string;
  /** Don't count as human activity (forwarded follow updates). */
  quiet?: boolean;
}

export interface ToolResult {
  text: string;
  isError?: boolean;
}

/** Everything a session's event handling needs between calls; persisted per session. */
export interface PumpState {
  sessionId: string;
  cursor: string | null;
  seen: string[];
  running: boolean;
  /** Tool-use event IDs waiting on us (custom tool results or approvals). */
  blockedOn: string[];
  /** Subset of blockedOn waiting on a person (approval buttons). */
  waitingHuman: string[];
  outbox: OutboundEvent[][];
  pendingContext: string | null;
  lastAuthor: string | null;
  quietTurn: boolean;
  stopRequestedBy: string | null;
  checklist: { msgId?: string; title?: string; items: ChecklistItem[] } | null;
  lastReply: { msgId: string; text: string } | null;
  routerText: string[];
  pendingMentions: string[];
  handledMentions: string[];
  uploadedOutputs: string[];
  /** Upload output files once this time has passed (they show up shortly after the turn). */
  outputsDueAt: number | null;
  /** user.* events we sent that have not shown up in the event stream yet. */
  unechoed: number;
  /** Everything we sent has shown up; keep polling until the session goes idle after it. */
  settleNeeded: boolean;
  /** When we last sent something the session will act on. */
  expectSince: number | null;
}

const MAX_INLINE_IMAGE = 3.75 * 1024 * 1024;
const MAX_INLINE_PDF = 5 * 1024 * 1024;
const INLINE_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const SEEN_MAX = 400;
const LOOKBACK_MS = 3000;
/** Stop waiting for the echo of something we sent after this long. */
const EXPECT_MAX_MS = 120000;
const ECHO_TYPES = ["user.message", "user.custom_tool_result", "user.tool_confirmation", "user.interrupt"];

function textOf(ev: RuntimeEvent): string {
  const content = Array.isArray(ev.content) ? ev.content : [];
  return content
    .filter((c: any) => c && c.type === "text" && typeof c.text === "string")
    .map((c: any) => c.text as string)
    .join("");
}

function safeFilename(name: string): string {
  return name.replace(/[^\w.\-]+/g, "_").replace(/^\.+/, "").slice(0, 120) || "file";
}

export function emptyPumpState(sessionId: string): PumpState {
  return {
    sessionId,
    cursor: null,
    seen: [],
    running: false,
    blockedOn: [],
    waitingHuman: [],
    outbox: [],
    pendingContext: null,
    lastAuthor: null,
    quietTurn: false,
    stopRequestedBy: null,
    checklist: null,
    lastReply: null,
    routerText: [],
    pendingMentions: [],
    handledMentions: [],
    uploadedOutputs: [],
    outputsDueAt: null,
    unechoed: 0,
    settleNeeded: false,
    expectSince: null,
  };
}

function remove(list: string[], id: string): string[] {
  return list.filter((x) => x !== id);
}

/**
 * Event handling for one agent session. Stateless between calls: state is loaded
 * from the store, changed under the session's lock, and saved. The pump loop (a
 * scheduler job) calls poll() while the session has work in flight.
 */
export class SessionPump {
  state!: PumpState;
  private dirty = false;
  private roomInfo?: RoomInfo;

  constructor(
    private readonly core: Core,
    public rec: SessionRecord,
  ) {}

  get id(): string {
    return this.rec.id;
  }

  get isRouter(): boolean {
    return this.rec.profile === "router";
  }

  get busy(): boolean {
    return this.state.running || this.state.blockedOn.length > 0;
  }

  static key(sessionId: string): string {
    return `pump:${sessionId}`;
  }

  static async loadState(core: Core, sessionId: string): Promise<PumpState> {
    const s = await core.store.get<PumpState>(SessionPump.key(sessionId));
    return s ? { ...emptyPumpState(sessionId), ...s } : emptyPumpState(sessionId);
  }

  /** Load state, run fn under the session lock, save state if it changed. */
  async locked<T>(fn: () => Promise<T>): Promise<T> {
    return withLock(`session:${this.id}`, async () => {
      this.state = await SessionPump.loadState(this.core, this.id);
      this.dirty = false;
      const fresh = await this.core.store.session(this.id);
      if (fresh) this.rec = fresh;
      try {
        return await fn();
      } finally {
        if (this.dirty) await this.core.store.put(SessionPump.key(this.id), this.state);
      }
    });
  }

  private touch(): void {
    this.dirty = true;
  }

  async room(): Promise<RoomInfo> {
    if (!this.roomInfo) {
      const r = await this.core.chat.room(this.rec.roomId);
      this.roomInfo = r || { id: this.rec.roomId, type: "c", label: this.rec.roomId, isGroupDm: false, usernames: [] };
    }
    return this.roomInfo;
  }

  // ---------------------------------------------------------------- activity (polling)

  async setActive(on: boolean): Promise<void> {
    if (on) {
      const now = Date.now();
      const cur = shared.pollTimes[this.id];
      shared.pollTimes[this.id] = { next: now, since: cur ? cur.since : now };
      if (!cur) await this.core.store.put(`pump-active:${this.id}`, { id: this.id }, ["pump-active"]);
      // A running loop picks the session up on its next pass; otherwise start one.
      if (shared.pumpLoopUntil <= now) await this.core.scheduler.kickPump().catch((err) => this.core.log.warn("pump kick failed", String(err)));
    } else {
      await this.core.store.del(`pump-active:${this.id}`);
      delete shared.pollTimes[this.id];
    }
  }

  // ---------------------------------------------------------------- outbound

  /**
   * Send events and remember that the session will act on them: until their echo and a
   * later idle show up in the stream, the session keeps being polled even if it doesn't
   * look busy yet (the running status can lag behind the send).
   */
  private async rawSend(events: OutboundEvent[]): Promise<void> {
    await this.core.runtime.send(this.id, events);
    const n = events.filter((e) => ECHO_TYPES.indexOf(e.type) >= 0).length;
    if (n) {
      this.state.unechoed += n;
      this.state.expectSince = Date.now();
      this.touch();
    }
  }

  /** Something we sent hasn't been answered by the session yet. */
  private expecting(): boolean {
    const s = this.state;
    if (!s.unechoed && !s.settleNeeded) return false;
    if (s.expectSince && Date.now() - s.expectSince > EXPECT_MAX_MS) {
      this.core.log.warn("gave up waiting for the session to pick up what was sent", this.id);
      s.unechoed = 0;
      s.settleNeeded = false;
      this.touch();
      return false;
    }
    return true;
  }

  private async send(events: OutboundEvent[]): Promise<void> {
    const settles = events.every((e) => e.type === "user.custom_tool_result" || e.type === "user.tool_confirmation" || e.type === "user.interrupt");
    if (!settles && this.state.blockedOn.length > 0) {
      this.state.outbox.push(events);
      this.touch();
      return;
    }
    try {
      await this.rawSend(events);
    } catch (err: any) {
      // The session may be waiting on a tool call we haven't seen yet.
      if (!settles && err && (err.status === 400 || err.status === 409)) {
        this.core.log.info("send refused, queueing until the session settles", this.id, String(err.message || err));
        this.state.outbox.push(events);
        this.touch();
        return;
      }
      throw err;
    }
  }

  private async flushOutbox(): Promise<void> {
    while (this.state.blockedOn.length === 0 && this.state.outbox.length) {
      const batch = this.state.outbox.shift()!;
      this.touch();
      await this.rawSend(batch).catch((err) => this.core.log.warn("queued send failed", this.id, String(err)));
    }
  }

  setContext(text: string): void {
    this.state.pendingContext = text;
    this.touch();
  }

  /** Hand a message to the session. Call inside locked(). */
  async deliver(inbound: Inbound): Promise<void> {
    if (inbound.author && !inbound.quiet) this.state.lastAuthor = inbound.author;
    this.state.quietTurn = !!inbound.quiet;
    this.touch();
    const sysOk = supportsSystemMessages(this.rec.model);
    if (inbound.note && sysOk && !this.state.pendingContext) {
      await this.send([{ type: "system.message", content: [{ type: "text", text: inbound.text }] }]);
      await this.setActive(true);
      return;
    }
    const blocks: ContentBlock[] = [];
    const fileLines: string[] = [];
    for (const f of inbound.files || []) {
      try {
        const name = safeFilename(f.filename);
        const mount = `/mnt/session/uploads/${shortId(4)}-${name}`;
        const fileId = await this.core.runtime.uploadFile(f.data, name, f.mime);
        await this.core.runtime.attachFile(this.id, fileId, mount);
        fileLines.push(`[file from chat mounted at ${mount}]`);
        if (INLINE_IMAGE_TYPES.indexOf(f.mime) >= 0 && f.data.length <= MAX_INLINE_IMAGE) {
          blocks.push({ type: "image", source: { type: "base64", media_type: f.mime, data: f.data.toString("base64") } });
        } else if (f.mime === "application/pdf" && f.data.length <= MAX_INLINE_PDF) {
          blocks.push({ type: "document", source: { type: "base64", media_type: f.mime, data: f.data.toString("base64") } });
        }
      } catch (err) {
        this.core.log.warn("file hand-off failed", this.id, f.filename, String(err));
        fileLines.push(`[a file named ${f.filename} could not be attached]`);
      }
    }
    let text = [inbound.text].concat(fileLines).filter(Boolean).join("\n");
    const events: OutboundEvent[] = [];
    if (this.state.pendingContext) {
      if (sysOk) events.push({ type: "system.message", content: [{ type: "text", text: this.state.pendingContext }] });
      else text = `${this.state.pendingContext}\n\n---\n\n${text}`;
      this.state.pendingContext = null;
    }
    events.push({ type: "user.message", content: ([{ type: "text", text }] as ContentBlock[]).concat(blocks) });
    if (inbound.mentionIds && inbound.mentionIds.length) this.state.pendingMentions = this.state.pendingMentions.concat(inbound.mentionIds);
    await this.send(events);
    if ((inbound.mentionIds && inbound.mentionIds.length) || !this.isRouter) await this.typing(true);
    await this.setActive(true);
  }

  async respondTool(toolUseId: string, result: ToolResult): Promise<void> {
    await this.rawSend([
      {
        type: "user.custom_tool_result",
        custom_tool_use_id: toolUseId,
        content: [{ type: "text", text: result.text }],
        ...(result.isError ? { is_error: true } : {}),
      },
    ]);
    this.state.blockedOn = remove(this.state.blockedOn, toolUseId);
    this.state.waitingHuman = remove(this.state.waitingHuman, toolUseId);
    this.touch();
    await this.flushOutbox();
    await this.setActive(true);
  }

  async confirm(toolUseId: string, result: "allow" | "deny", denyMessage?: string): Promise<void> {
    await this.rawSend([
      { type: "user.tool_confirmation", tool_use_id: toolUseId, result, ...(denyMessage ? { deny_message: denyMessage } : {}) },
    ]);
    this.state.blockedOn = remove(this.state.blockedOn, toolUseId);
    this.state.waitingHuman = remove(this.state.waitingHuman, toolUseId);
    this.touch();
    if (result === "allow") await this.typing(true);
    await this.flushOutbox();
    await this.setActive(true);
  }

  async interrupt(by: string): Promise<boolean> {
    if (!this.state.running && this.state.blockedOn.length === 0 && !this.expecting()) return false;
    this.state.stopRequestedBy = by;
    this.state.outbox = [];
    this.touch();
    await this.rawSend([{ type: "user.interrupt" }]);
    await this.setActive(true);
    return true;
  }

  // ---------------------------------------------------------------- polling

  /**
   * Fetch and handle new events. Returns false when the session needs no more polling
   * (turn finished and outputs uploaded, or waiting on a person).
   */
  async poll(): Promise<boolean> {
    if (this.rec.status !== "active") return false;
    const since = this.state.cursor ? new Date(Date.parse(this.state.cursor) - LOOKBACK_MS).toISOString() : null;
    const events = await this.core.runtime.listEvents(this.id, since);
    const answered: { [id: string]: true } = {};
    for (const ev of events) {
      if (ev.type === "user.custom_tool_result" && ev.custom_tool_use_id) answered[ev.custom_tool_use_id] = true;
      if (ev.type === "user.tool_confirmation" && ev.tool_use_id) answered[ev.tool_use_id] = true;
    }
    for (const ev of events) {
      if (!ev.id || this.state.seen.indexOf(ev.id) >= 0) continue;
      this.state.seen.push(ev.id);
      if (this.state.seen.length > SEEN_MAX) this.state.seen = this.state.seen.slice(-SEEN_MAX);
      const t = eventTime(ev);
      if (t && (!this.state.cursor || t > this.state.cursor)) this.state.cursor = t;
      this.touch();
      if (answered[ev.id] && (ev.type === "agent.custom_tool_use" || ev.type === "agent.tool_use" || ev.type === "agent.mcp_tool_use")) continue;
      try {
        await this.handle(ev);
      } catch (err) {
        this.core.log.error("event handling failed", this.id, ev.type, String((err as Error) && (err as Error).stack ? (err as Error).stack : err));
      }
      if (this.rec.status !== "active") return false;
    }
    if (this.state.running) {
      await this.typing(true);
      return true;
    }
    if (this.state.outputsDueAt && Date.now() >= this.state.outputsDueAt) {
      this.state.outputsDueAt = null;
      this.touch();
      if (!this.isRouter) await this.uploadOutputs();
    }
    if (this.state.outputsDueAt) return true;
    const blockedOnTools = this.state.blockedOn.filter((id) => this.state.waitingHuman.indexOf(id) < 0);
    // Queued messages wait for the tool calls they are stuck behind; a person's approval wakes the pump again.
    const queued = this.state.outbox.length > 0 && this.state.waitingHuman.length === 0;
    return blockedOnTools.length > 0 || queued || this.expecting();
  }

  // ---------------------------------------------------------------- inbound events

  private async handle(ev: RuntimeEvent): Promise<void> {
    switch (ev.type) {
      case "user.message":
      case "user.custom_tool_result":
      case "user.tool_confirmation":
      case "user.interrupt":
        if (this.state.unechoed > 0) {
          this.state.unechoed--;
          if (this.state.unechoed === 0) this.state.settleNeeded = true;
          this.touch();
        }
        break;
      case "session.status_running":
        this.state.running = true;
        this.touch();
        break;
      case "session.status_idle":
        await this.onIdle(ev);
        break;
      case "session.status_terminated":
        this.state.running = false;
        this.state.unechoed = 0;
        this.state.settleNeeded = false;
        this.touch();
        await this.typing(false);
        await this.notice(":warning: This session ended on the Claude side. Reply here to start a fresh one (it rereads the thread).");
        await this.core.sessions.close(this.rec, "terminated");
        this.rec.status = "closed";
        break;
      case "session.error": {
        const err = ev.error || {};
        const retry = (err.retry_status && err.retry_status.type) || err.retry_status;
        this.core.log.warn("session error", this.id, JSON.stringify(err).slice(0, 500));
        if (retry === "exhausted" || retry === "terminal") {
          await this.notice(`:warning: Claude hit an error: ${truncate(String(err.message || err.type || "unknown error"), 300)}`);
        }
        break;
      }
      case "session.usage": {
        const amount = Number(ev.list_cost && ev.list_cost.amount);
        if (Number.isFinite(amount)) await this.core.store.recordSessionCost(this.id, amount);
        break;
      }
      case "agent.message":
        await this.onAgentText(textOf(ev));
        break;
      case "agent.custom_tool_use":
        await this.onCustomTool(ev);
        break;
      case "agent.tool_use":
      case "agent.mcp_tool_use":
        if (ev.evaluated_permission === "ask") await this.requestApproval(ev);
        break;
      default:
        break;
    }
  }

  private async onAgentText(raw: string): Promise<void> {
    const text = raw.trim();
    if (!text) return;
    if (this.isRouter) {
      if (text !== "NO_REPLY") {
        this.state.routerText.push(text.replace(/\bNO_REPLY\b/g, "").trim());
        this.touch();
      }
      return;
    }
    if (/^NO_REPLY\W*$/.test(text)) return;
    await this.postReply(text.replace(/\n*NO_REPLY\s*$/, ""));
  }

  /** Post a reply into the session's thread (or DM) and remember it for the footer. */
  async postReply(text: string, opts: { threadId?: string | null } = {}): Promise<string> {
    const threadId = opts.threadId === undefined ? this.rec.threadId : opts.threadId;
    const msgId = await this.core.chat.post(this.rec.roomId, text, { threadId, taskTitle: this.rec.title });
    const parts = splitMessage(text);
    this.state.lastReply = { msgId, text: parts[parts.length - 1] };
    this.touch();
    await this.core.store.recordPosted({ msgId, sessionId: this.id, roomId: this.rec.roomId, threadId: threadId || null, kind: "reply" });
    return msgId;
  }

  private async onCustomTool(ev: RuntimeEvent): Promise<void> {
    if (this.state.blockedOn.indexOf(ev.id) < 0) this.state.blockedOn.push(ev.id);
    this.touch();
    let result: ToolResult | "deferred";
    try {
      result = await this.core.tools.execute(this, ev.name, (ev.input || {}) as Record<string, unknown>, ev.id);
    } catch (err) {
      this.core.log.warn("tool failed", this.id, ev.name, String(err));
      result = { text: `Tool failed: ${String((err as Error) && (err as Error).message ? (err as Error).message : err)}`, isError: true };
    }
    if (result === "deferred") {
      if (this.state.waitingHuman.indexOf(ev.id) < 0) this.state.waitingHuman.push(ev.id);
      return;
    }
    await this.respondTool(ev.id, result);
  }

  private describeToolUse(ev: RuntimeEvent): string {
    const name = ev.type === "agent.mcp_tool_use" ? `${ev.mcp_server_name || "connector"} / ${ev.name}` : ev.name;
    const input = ev.input || {};
    const detail =
      typeof input.command === "string"
        ? input.command
        : typeof input.url === "string" && Object.keys(input).length === 1
          ? input.url
          : JSON.stringify(input, null, 2);
    return `:raised_hand: Claude wants to use *${name}*:\n\`\`\`\n${truncate(String(detail), 1500)}\n\`\`\``;
  }

  private async requestApproval(ev: RuntimeEvent): Promise<void> {
    const { store, config, chat } = this.core;
    if (this.state.blockedOn.indexOf(ev.id) < 0) this.state.blockedOn.push(ev.id);
    if (this.state.waitingHuman.indexOf(ev.id) < 0) this.state.waitingHuman.push(ev.id);
    this.touch();
    const id = stableId(this.id, ev.id);
    if (await store.approval(id)) return;
    const summary = this.describeToolUse(ev);
    const who = config.access.approvals === "requester" && this.rec.createdBy ? `@${this.rec.createdBy}` : "Anyone here";
    await store.insertApproval({
      id,
      kind: "tool",
      sessionId: this.id,
      eventId: ev.id,
      roomId: this.rec.roomId,
      threadId: this.rec.threadId,
      requestedBy: this.rec.createdBy,
      summary,
      payload: JSON.stringify({ name: ev.name, server: ev.mcp_server_name, input: ev.input }),
      status: "pending",
      createdAt: Date.now(),
      messageId: null,
    });
    const msgId = await chat.post(this.rec.roomId, `${summary}\n${who} can approve or deny below (or \`/claude approve ${id}\`).`, {
      threadId: this.rec.threadId,
      blocks: approvalBlocks(id),
      taskTitle: this.rec.title,
    });
    await store.setApproval(id, { messageId: msgId });
    await store.recordPosted({ msgId, sessionId: this.id, roomId: this.rec.roomId, threadId: this.rec.threadId, kind: "approval" });
    await store.audit({ roomId: this.rec.roomId, threadId: this.rec.threadId, sessionId: this.id, action: "approval.requested", detail: { id, tool: ev.name } });
    await this.typing(false);
  }

  private async onIdle(ev: RuntimeEvent): Promise<void> {
    const reason: string = (ev.stop_reason && ev.stop_reason.type) || "end_turn";
    // Events are handled in stream order: an idle after every echo answers what we sent.
    if (this.state.unechoed === 0 && this.state.settleNeeded) {
      this.state.settleNeeded = false;
      this.touch();
    }
    if (reason === "requires_action") {
      this.state.running = false;
      this.touch();
      if (this.state.waitingHuman.length) await this.typing(false);
      return;
    }
    await this.finishTurn();
    if (reason === "retries_exhausted") {
      await this.notice(":warning: I hit repeated errors and stopped. Reply here to have me try again.");
    } else if (reason === "budget_reached") {
      const usd = this.core.sessions.settingsFor(await this.room()).sessionBudgetUsd;
      await this.notice(
        `:money_with_wings: This session reached its budget${usd ? ` of ${formatUsd(usd * 100)}` : ""}. Reply here to start a fresh session; it rereads the thread.`,
      );
      await this.core.sessions.close(this.rec, "budget reached");
      this.rec.status = "closed";
    } else if (reason !== "end_turn") {
      this.core.log.warn("session stopped", this.id, reason);
      await this.notice(`:warning: I stopped (${reason}). Reply here to continue.`);
    }
  }

  private async finishTurn(): Promise<void> {
    const { chat, store, runtime } = this.core;
    this.state.running = false;
    this.touch();
    await this.typing(false);

    if (this.isRouter) await this.routerFallback();

    const cl = this.state.checklist;
    if (cl && cl.msgId) {
      await chat
        .update(this.rec.roomId, cl.msgId, renderChecklist(cl.items, { title: cl.title, running: false }), [])
        .catch((err) => this.core.log.debug("checklist finalize failed", String(err)));
    }

    if (this.state.stopRequestedBy) {
      await this.notice(`:octagonal_sign: Stopped by @${this.state.stopRequestedBy}. Reply here to continue.`);
      this.state.stopRequestedBy = null;
    } else if (this.state.lastReply && !this.isRouter) {
      const withFooter = `${this.state.lastReply.text}\n\n${footer(this.rec.model, this.rec.fast)}`;
      if (withFooter.length <= 4900) {
        await chat.update(this.rec.roomId, this.state.lastReply.msgId, withFooter).catch((err) => this.core.log.debug("footer failed", String(err)));
      }
    }

    try {
      const cents = await runtime.costCents(this.id);
      if (cents != null) await store.recordSessionCost(this.id, cents);
    } catch (err) {
      this.core.log.debug("cost lookup failed", String(err));
    }

    if (!this.state.quietTurn) await store.touchSession(this.id);
    await this.flushOutbox();
    this.state.checklist = null;
    this.state.lastReply = null;
    this.state.outputsDueAt = this.isRouter ? null : Date.now() + (runtime.name === "fake" ? 0 : 2500);
  }

  private async routerFallback(): Promise<void> {
    const unhandled = this.state.pendingMentions.filter((m) => this.state.handledMentions.indexOf(m) < 0);
    const text = this.state.routerText.filter(Boolean).join("\n\n").trim();
    if (unhandled.length && text) {
      const target = unhandled[unhandled.length - 1];
      const msgId = await this.core.chat.post(this.rec.roomId, text, { threadId: target });
      await this.core.store.recordPosted({ msgId, sessionId: this.id, roomId: this.rec.roomId, threadId: target, kind: "reply" });
    } else if (unhandled.length) {
      this.core.log.warn("router left mentions unanswered", this.id, unhandled.join(","));
    }
    this.state.pendingMentions = [];
    this.state.handledMentions = [];
    this.state.routerText = [];
    this.touch();
  }

  markMentionHandled(messageId: string): void {
    if (this.state.handledMentions.indexOf(messageId) < 0) this.state.handledMentions.push(messageId);
    this.touch();
  }

  pendingMentionIds(): string[] {
    return this.state.pendingMentions.filter((m) => this.state.handledMentions.indexOf(m) < 0);
  }

  private async uploadOutputs(): Promise<void> {
    const { runtime, chat } = this.core;
    let files;
    try {
      files = await runtime.outputFiles(this.id);
    } catch (err) {
      this.core.log.debug("listing outputs failed", String(err));
      return;
    }
    for (const f of files) {
      if (this.state.uploadedOutputs.indexOf(f.id) >= 0) continue;
      this.state.uploadedOutputs.push(f.id);
      this.touch();
      try {
        if (f.size > 100 * 1024 * 1024) {
          await this.notice(`:package: ${f.filename} is too large to attach (${Math.round(f.size / 1048576)} MB).`);
          continue;
        }
        const data = await runtime.download(f.id);
        await chat.upload(this.rec.roomId, this.rec.threadId, data, f.filename);
      } catch (err) {
        this.core.log.warn("output upload failed", this.id, f.filename, String(err));
      }
    }
  }

  async notice(text: string): Promise<void> {
    try {
      const target = this.isRouter ? this.state.pendingMentions[this.state.pendingMentions.length - 1] : this.rec.threadId;
      if (this.isRouter && !target) return;
      const msgId = await this.core.chat.post(this.rec.roomId, text, { threadId: target || null });
      await this.core.store.recordPosted({ msgId, sessionId: this.id, roomId: this.rec.roomId, threadId: target || null, kind: "notice" });
    } catch (err) {
      this.core.log.warn("notice failed", this.id, String(err));
    }
  }

  // ---------------------------------------------------------------- checklist and title

  async updateChecklist(title: string | undefined, items: ChecklistItem[]): Promise<void> {
    const { chat, store } = this.core;
    const cl = this.state.checklist || { items: [] };
    this.state.checklist = cl;
    cl.items = items;
    if (title) cl.title = title;
    this.touch();
    const text = renderChecklist(items, { title: cl.title, running: true, stopHint: "working… reply here to steer, or press Stop" });
    if (cl.msgId) {
      await chat.update(this.rec.roomId, cl.msgId, text);
    } else {
      cl.msgId = await chat.post(this.rec.roomId, text, { threadId: this.rec.threadId, taskTitle: this.rec.title, blocks: stopBlocks(this.id) });
      await store.recordPosted({ msgId: cl.msgId, sessionId: this.id, roomId: this.rec.roomId, threadId: this.rec.threadId, kind: "checklist" });
    }
  }

  async setTaskTitle(title: string): Promise<void> {
    const clean = title.trim().slice(0, 60);
    await this.core.store.patchSession(this.id, { title: clean });
    this.rec.title = clean;
    if (this.rec.threadId) await this.core.store.updateThread(`${this.rec.roomId}:${this.rec.threadId}`, { title: clean });
  }

  // ---------------------------------------------------------------- typing

  async typing(on: boolean): Promise<void> {
    const rid = this.rec.roomId;
    const now = Date.now();
    if (on && now - (shared.typingAt[rid] || 0) < 4000) return;
    if (on) shared.typingAt[rid] = now;
    else delete shared.typingAt[rid];
    await this.core.chat.typing(rid, on).catch(() => undefined);
  }
}
