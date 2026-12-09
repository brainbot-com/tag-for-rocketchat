import type { SessionRecord } from "../store/db.js";
import { shortId } from "../store/db.js";
import { supportsSystemMessages, type ContentBlock, type OutboundEvent, type RuntimeEvent } from "../runtime/types.js";
import type { RcAttachment } from "../rocketchat/types.js";
import type { Core } from "./context.js";
import type { RoomInfo } from "./chat.js";
import { footer, formatUsd, renderChecklist, splitMessage, truncate, type ChecklistItem } from "./format.js";
import { log } from "../log.js";

export interface InboundFile {
  data: Buffer;
  filename: string;
  mime: string;
}

export interface Inbound {
  text: string;
  files?: InboundFile[];
  /** Router sessions: IDs of messages in this batch that @-mentioned Claude. */
  mentionIds?: string[];
  /** Deliver as a context note (system message) rather than a new request, when the model allows it. */
  note?: boolean;
  /** Username of the person whose message this is (for routines, audit). */
  author?: string;
  /** Don't count as human activity (forwarded follow updates). */
  quiet?: boolean;
}

export interface ToolResult {
  text: string;
  isError?: boolean;
}

const MAX_INLINE_IMAGE = 3.75 * 1024 * 1024;
const MAX_INLINE_PDF = 5 * 1024 * 1024;
const INLINE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

function textOf(ev: RuntimeEvent): string {
  const content = Array.isArray(ev.content) ? ev.content : [];
  return content
    .filter((c: any) => c?.type === "text" && typeof c.text === "string")
    .map((c: any) => c.text as string)
    .join("");
}

function safeFilename(name: string): string {
  return name.replace(/[^\w.\-]+/g, "_").replace(/^\.+/, "").slice(0, 120) || "file";
}

/**
 * One per open agent session: keeps the event stream open while the session works,
 * turns agent events into Rocket.Chat posts, answers custom tools, raises approvals,
 * and queues inbound messages while the session waits on an approval.
 */
export class SessionPump {
  readonly id: string;
  private ac?: AbortController;
  private opening?: Promise<void>;
  private chain: Promise<void> = Promise.resolve();
  private closed = false;
  private idleTimer?: NodeJS.Timeout;
  private typingTimer?: NodeJS.Timeout;
  private reopenTimer?: NodeJS.Timeout;
  private pendingContext?: string;
  private outbox: OutboundEvent[][] = [];
  private roomInfo?: RoomInfo;

  running = false;
  stopRequestedBy?: string;
  /** Who spoke to this session last. */
  lastAuthor?: string;
  private quietTurn = false;
  /** Tool-use event IDs waiting on us (custom tool results or approvals). */
  readonly blockedOn = new Set<string>();

  // Per-turn state
  private checklist?: { msgId?: string; title?: string; items: ChecklistItem[] };
  private lastReply?: { msgId: string; text: string };
  private routerText: string[] = [];
  private pendingMentions: string[] = [];
  private handledMentions = new Set<string>();
  private postedThisTurn = 0;

  constructor(
    private readonly core: Core,
    public rec: SessionRecord,
  ) {
    this.id = rec.id;
  }

  get busy(): boolean {
    return this.running || this.blockedOn.size > 0;
  }

  get isRouter(): boolean {
    return this.rec.profile === "router";
  }

  async room(): Promise<RoomInfo> {
    if (!this.roomInfo) {
      const r = await this.core.chat.room(this.rec.roomId);
      this.roomInfo = r ?? { id: this.rec.roomId, type: "c", label: this.rec.roomId, isGroupDm: false, usernames: [] };
    }
    return this.roomInfo;
  }

  setContext(text: string): void {
    this.pendingContext = text;
  }

  refresh(): void {
    this.rec = this.core.store.session(this.id) ?? this.rec;
  }

  // ---------------------------------------------------------------- stream

  /** Open the event stream (if not open) and catch up on anything missed. */
  async open(): Promise<void> {
    if (this.closed) return;
    if (this.ac) return this.opening;
    const ac = new AbortController();
    this.ac = ac;
    this.opening = (async () => {
      const iterable = await this.core.runtime.openStream(this.id, ac.signal);
      await this.consolidate();
      void this.consume(iterable, ac);
    })();
    try {
      await this.opening;
    } catch (err) {
      if (this.ac === ac) this.ac = undefined;
      throw err;
    }
  }

  private async consume(iterable: AsyncIterable<RuntimeEvent>, ac: AbortController): Promise<void> {
    try {
      for await (const ev of iterable) this.enqueue(ev);
    } catch (err) {
      if (!ac.signal.aborted) log.warn("event stream error", { session: this.id, err: String(err) });
    }
    if (this.ac === ac) this.ac = undefined;
    if (!ac.signal.aborted && !this.closed && this.busy) {
      // Unexpected end while work is in flight: reconnect and catch up from history.
      this.reopenTimer = setTimeout(() => this.open().catch((e) => log.warn("reopen failed", { session: this.id, err: String(e) })), 2000);
    }
  }

  /** Replay persisted events we have not handled yet (after a restart or a dropped stream). */
  private async consolidate(): Promise<void> {
    const since = this.rec.lastEventAt ?? this.core.store.session(this.id)?.lastEventAt;
    if (!since) return;
    const from = new Date(Date.parse(since) - 60_000).toISOString();
    const events: RuntimeEvent[] = [];
    for await (const ev of this.core.runtime.history(this.id, from)) events.push(ev);
    const answered = new Set<string>();
    for (const ev of events) {
      if (ev.type === "user.custom_tool_result" && ev.custom_tool_use_id) answered.add(ev.custom_tool_use_id);
      if (ev.type === "user.tool_confirmation" && ev.tool_use_id) answered.add(ev.tool_use_id);
    }
    for (const ev of events) {
      if (answered.has(ev.id) && (ev.type === "agent.custom_tool_use" || ev.type === "agent.tool_use" || ev.type === "agent.mcp_tool_use")) {
        this.core.store.markProcessed(this.id, ev.id);
        continue;
      }
      this.enqueue(ev);
    }
    await this.chain;
  }

  private enqueue(ev: RuntimeEvent): void {
    this.chain = this.chain
      .then(() => this.handle(ev))
      .catch((err) => log.error("event handling failed", { session: this.id, type: ev.type, err: String(err?.stack ?? err) }));
  }

  private closeStream(): void {
    this.ac?.abort();
    this.ac = undefined;
  }

  shutdown(): void {
    this.closed = true;
    this.stopTyping();
    clearTimeout(this.idleTimer);
    clearTimeout(this.reopenTimer);
    this.closeStream();
  }

  // ---------------------------------------------------------------- outbound

  private async send(events: OutboundEvent[]): Promise<void> {
    const settles = events.every((e) => e.type === "user.custom_tool_result" || e.type === "user.tool_confirmation" || e.type === "user.interrupt");
    if (!settles && this.blockedOn.size > 0) {
      this.outbox.push(events);
      return;
    }
    try {
      await this.core.runtime.send(this.id, events);
    } catch (err: any) {
      // The session may have started waiting on a tool call we haven't seen yet.
      if (!settles && (err?.status === 400 || err?.status === 409)) {
        log.info("send refused, queueing until the session settles", { session: this.id, err: String(err?.message ?? err) });
        this.outbox.push(events);
        return;
      }
      throw err;
    }
  }

  private async flushOutbox(): Promise<void> {
    while (this.blockedOn.size === 0 && this.outbox.length) {
      const batch = this.outbox.shift()!;
      await this.core.runtime.send(this.id, batch).catch((err) => log.warn("queued send failed", { session: this.id, err: String(err) }));
    }
  }

  async deliver(inbound: Inbound): Promise<void> {
    clearTimeout(this.idleTimer);
    if (inbound.author && !inbound.quiet) this.lastAuthor = inbound.author;
    this.quietTurn = !!inbound.quiet;
    const sysOk = supportsSystemMessages(this.rec.model);
    if (inbound.note && sysOk && !this.pendingContext) {
      await this.send([{ type: "system.message", content: [{ type: "text", text: inbound.text }] }]);
      return;
    }
    const blocks: ContentBlock[] = [];
    const fileLines: string[] = [];
    for (const f of inbound.files ?? []) {
      try {
        const name = safeFilename(f.filename);
        const mount = `/mnt/session/uploads/${shortId(4)}-${name}`;
        const fileId = await this.core.runtime.uploadFile(f.data, name, f.mime);
        await this.core.runtime.attachFile(this.id, fileId, mount);
        fileLines.push(`[file from chat mounted at ${mount}]`);
        if (INLINE_IMAGE_TYPES.has(f.mime) && f.data.length <= MAX_INLINE_IMAGE) {
          blocks.push({ type: "image", source: { type: "base64", media_type: f.mime, data: f.data.toString("base64") } });
        } else if (f.mime === "application/pdf" && f.data.length <= MAX_INLINE_PDF) {
          blocks.push({ type: "document", source: { type: "base64", media_type: f.mime, data: f.data.toString("base64") } });
        }
      } catch (err) {
        log.warn("file hand-off failed", { session: this.id, file: f.filename, err: String(err) });
        fileLines.push(`[a file named ${f.filename} could not be attached]`);
      }
    }
    let text = [inbound.text, ...fileLines].filter(Boolean).join("\n");
    const events: OutboundEvent[] = [];
    if (this.pendingContext) {
      if (sysOk) events.push({ type: "system.message", content: [{ type: "text", text: this.pendingContext }] });
      else text = `${this.pendingContext}\n\n---\n\n${text}`;
      this.pendingContext = undefined;
    }
    events.push({ type: "user.message", content: [{ type: "text", text }, ...blocks] });
    if (inbound.mentionIds?.length) this.pendingMentions.push(...inbound.mentionIds);
    await this.send(events);
    if (inbound.mentionIds?.length || !this.isRouter) this.startTyping();
  }

  async respondTool(toolUseId: string, result: ToolResult): Promise<void> {
    await this.core.runtime.send(this.id, [
      { type: "user.custom_tool_result", custom_tool_use_id: toolUseId, content: [{ type: "text", text: result.text }], ...(result.isError ? { is_error: true } : {}) },
    ]);
    this.blockedOn.delete(toolUseId);
    await this.flushOutbox();
  }

  async confirm(toolUseId: string, result: "allow" | "deny", denyMessage?: string): Promise<void> {
    await this.core.runtime.send(this.id, [
      { type: "user.tool_confirmation", tool_use_id: toolUseId, result, ...(denyMessage ? { deny_message: denyMessage } : {}) },
    ]);
    this.blockedOn.delete(toolUseId);
    if (result === "allow") this.startTyping();
    await this.flushOutbox();
  }

  async interrupt(by: string): Promise<boolean> {
    if (!this.running && this.blockedOn.size === 0) return false;
    this.stopRequestedBy = by;
    this.outbox = [];
    await this.core.runtime.send(this.id, [{ type: "user.interrupt" }]);
    return true;
  }

  // ---------------------------------------------------------------- inbound events

  private async handle(ev: RuntimeEvent): Promise<void> {
    const { store } = this.core;
    if (this.closed) return;
    if (ev.id) {
      if (store.isProcessed(this.id, ev.id)) return;
      store.markProcessed(this.id, ev.id);
    }
    if (ev.processed_at) {
      store.setLastEventAt(this.id, ev.processed_at);
      this.rec.lastEventAt = ev.processed_at;
    }
    switch (ev.type) {
      case "session.status_running":
        this.running = true;
        clearTimeout(this.idleTimer);
        break;
      case "session.status_idle":
        await this.onIdle(ev);
        break;
      case "session.status_terminated":
        this.running = false;
        this.stopTyping();
        await this.notice(":warning: This session ended on the Claude side. Reply here to start a fresh one (it rereads the thread).");
        await this.core.sessions.close(this.rec, "terminated");
        break;
      case "session.error": {
        const err = ev.error ?? {};
        const retry = err.retry_status?.type ?? err.retry_status;
        log.warn("session error", { session: this.id, error: err });
        if (retry === "exhausted" || retry === "terminal") {
          await this.notice(`:warning: Claude hit an error: ${truncate(String(err.message ?? err.type ?? "unknown error"), 300)}`);
        }
        break;
      }
      case "session.usage": {
        const amount = Number(ev.list_cost?.amount);
        if (Number.isFinite(amount)) store.recordSessionCost(this.id, amount);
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
      if (text !== "NO_REPLY") this.routerText.push(text.replace(/\bNO_REPLY\b/g, "").trim());
      return;
    }
    if (text === "NO_REPLY" || /^NO_REPLY\W*$/.test(text)) return;
    await this.postReply(text.replace(/\n*NO_REPLY\s*$/, ""));
  }

  /** Post a worker reply into its thread (or DM) and remember it for the footer. */
  async postReply(text: string, opts: { tmid?: string | null } = {}): Promise<string> {
    const { chat, store } = this.core;
    const tmid = opts.tmid === undefined ? this.rec.threadId : opts.tmid;
    const msg = await chat.post(this.rec.roomId, text, { tmid: tmid ?? undefined, taskTitle: this.rec.title });
    const parts = splitMessage(text);
    this.lastReply = { msgId: msg._id, text: parts[parts.length - 1] };
    this.postedThisTurn++;
    store.recordPosted({ msgId: msg._id, sessionId: this.id, roomId: this.rec.roomId, threadId: tmid ?? null, kind: "reply" });
    if (!this.isRouter) this.typingPulse();
    return msg._id;
  }

  private async onCustomTool(ev: RuntimeEvent): Promise<void> {
    this.blockedOn.add(ev.id);
    let result: ToolResult | "deferred";
    try {
      result = await this.core.tools.execute(this, ev.name, (ev.input ?? {}) as Record<string, unknown>, ev.id);
    } catch (err) {
      log.warn("tool failed", { session: this.id, tool: ev.name, err: String(err) });
      result = { text: `Tool failed: ${String((err as Error)?.message ?? err)}`, isError: true };
    }
    if (result === "deferred") return;
    await this.respondTool(ev.id, result);
  }

  private describeToolUse(ev: RuntimeEvent): string {
    const name = ev.type === "agent.mcp_tool_use" ? `${ev.mcp_server_name ?? "connector"} / ${ev.name}` : ev.name;
    const input = ev.input ?? {};
    const detail =
      typeof input.command === "string" ? input.command : typeof input.url === "string" && Object.keys(input).length === 1 ? input.url : JSON.stringify(input, null, 2);
    return `:raised_hand: Claude wants to use *${name}*:\n\`\`\`\n${truncate(String(detail), 1500)}\n\`\`\``;
  }

  private async requestApproval(ev: RuntimeEvent): Promise<void> {
    const { store, config, chat } = this.core;
    this.blockedOn.add(ev.id);
    const existing = store.approvalForEvent(this.id, ev.id);
    if (existing) return;
    const id = shortId(6);
    const summary = this.describeToolUse(ev);
    const who = config.access.approvals === "requester" && this.rec.createdBy ? `@${this.rec.createdBy}` : "anyone here";
    store.insertApproval({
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
    const msg = await chat.post(
      this.rec.roomId,
      `${summary}\n${who} can approve with \`@${chat.botUsername} !approve ${id}\` or deny with \`@${chat.botUsername} !deny ${id}\`.`,
      { tmid: this.rec.threadId ?? undefined, attachments: approvalButtons(chat.botUsername, id), taskTitle: this.rec.title },
    );
    store.setApprovalStatus(id, "pending", msg._id);
    store.recordPosted({ msgId: msg._id, sessionId: this.id, roomId: this.rec.roomId, threadId: this.rec.threadId, kind: "approval" });
    store.audit({ roomId: this.rec.roomId, threadId: this.rec.threadId, sessionId: this.id, action: "approval.requested", detail: { id, tool: ev.name } });
    this.stopTyping();
  }

  private async onIdle(ev: RuntimeEvent): Promise<void> {
    const reason: string = ev.stop_reason?.type ?? "end_turn";
    if (reason === "requires_action") {
      this.running = false;
      if ([...this.blockedOn].some((id) => this.core.store.approvalForEvent(this.id, id))) this.stopTyping();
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
    } else if (reason !== "end_turn") {
      log.warn("session stopped", { session: this.id, reason });
      await this.notice(`:warning: I stopped (${reason}). Reply here to continue.`);
    }
  }

  private async finishTurn(): Promise<void> {
    const { chat, store, config, runtime } = this.core;
    this.running = false;
    this.stopTyping();

    if (this.isRouter) await this.routerFallback();

    if (this.checklist?.msgId) {
      await chat
        .update(this.rec.roomId, this.checklist.msgId, renderChecklist(this.checklist.items, { title: this.checklist.title, running: false }))
        .catch((err) => log.debug("checklist finalize failed", String(err)));
    }

    if (this.stopRequestedBy) {
      await this.notice(`:octagonal_sign: Stopped by @${this.stopRequestedBy}. Reply here to continue.`);
      this.stopRequestedBy = undefined;
    } else if (this.lastReply && !this.isRouter) {
      const withFooter = `${this.lastReply.text}\n\n${footer(this.rec.model, this.rec.fast)}`;
      if (withFooter.length <= 4900) {
        await chat.update(this.rec.roomId, this.lastReply.msgId, withFooter).catch((err) => log.debug("footer failed", String(err)));
      }
    }

    if (!this.isRouter) await this.uploadOutputs();

    try {
      const cents = await runtime.costCents(this.id);
      if (cents != null) store.recordSessionCost(this.id, cents);
    } catch (err) {
      log.debug("cost lookup failed", String(err));
    }

    if (!this.quietTurn) store.touchSession(this.id);
    await this.flushOutbox();
    this.checklist = undefined;
    this.lastReply = undefined;
    this.postedThisTurn = 0;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (!this.busy) this.closeStream();
    }, config.sessions.streamIdleCloseSeconds * 1000);
  }

  private async routerFallback(): Promise<void> {
    const unhandled = this.pendingMentions.filter((m) => !this.handledMentions.has(m));
    const text = this.routerText.filter(Boolean).join("\n\n").trim();
    if (unhandled.length && text) {
      const target = unhandled[unhandled.length - 1];
      const msg = await this.core.chat.post(this.rec.roomId, text, { tmid: target });
      this.core.store.recordPosted({ msgId: msg._id, sessionId: this.id, roomId: this.rec.roomId, threadId: target, kind: "reply" });
    } else if (unhandled.length) {
      log.warn("router left mentions unanswered", { session: this.id, unhandled });
    }
    this.pendingMentions = [];
    this.handledMentions.clear();
    this.routerText = [];
  }

  markMentionHandled(messageId: string): void {
    this.handledMentions.add(messageId);
  }

  pendingMentionIds(): string[] {
    return this.pendingMentions.filter((m) => !this.handledMentions.has(m));
  }

  private async uploadOutputs(): Promise<void> {
    const { runtime, store, chat } = this.core;
    let files;
    try {
      await new Promise((r) => setTimeout(r, runtime.name === "fake" ? 0 : 2000));
      files = await runtime.outputFiles(this.id);
    } catch (err) {
      log.debug("listing outputs failed", String(err));
      return;
    }
    for (const f of files) {
      if (store.isOutputUploaded(this.id, f.id)) continue;
      store.markOutputUploaded(this.id, f.id);
      try {
        if (f.size > 100 * 1024 * 1024) {
          await this.notice(`:package: ${f.filename} is too large to attach (${Math.round(f.size / 1048576)} MB).`);
          continue;
        }
        const data = await runtime.download(f.id);
        await chat.rest.upload(this.rec.roomId, { data, filename: f.filename, mime: f.mime }, { tmid: this.rec.threadId ?? undefined });
      } catch (err) {
        log.warn("output upload failed", { session: this.id, file: f.filename, err: String(err) });
      }
    }
  }

  async notice(text: string): Promise<void> {
    try {
      const target = this.isRouter ? this.pendingMentions[this.pendingMentions.length - 1] : this.rec.threadId;
      if (this.isRouter && !target) return;
      const msg = await this.core.chat.post(this.rec.roomId, text, { tmid: target ?? undefined });
      this.core.store.recordPosted({ msgId: msg._id, sessionId: this.id, roomId: this.rec.roomId, threadId: target ?? null, kind: "notice" });
    } catch (err) {
      log.warn("notice failed", { session: this.id, err: String(err) });
    }
  }

  // ---------------------------------------------------------------- checklist and title

  async updateChecklist(title: string | undefined, items: ChecklistItem[]): Promise<void> {
    const { chat, store } = this.core;
    const stopHint = `working… reply here to steer, or \`@${chat.botUsername} !stop\``;
    const cl = (this.checklist ??= { items: [] });
    cl.items = items;
    if (title) cl.title = title;
    const text = renderChecklist(items, { title: cl.title, running: true, stopHint });
    if (cl.msgId) {
      await chat.update(this.rec.roomId, cl.msgId, text);
    } else {
      const msg = await chat.post(this.rec.roomId, text, { tmid: this.rec.threadId ?? undefined, taskTitle: this.rec.title });
      cl.msgId = msg._id;
      store.recordPosted({ msgId: msg._id, sessionId: this.id, roomId: this.rec.roomId, threadId: this.rec.threadId, kind: "checklist" });
    }
  }

  setTaskTitle(title: string): void {
    const clean = title.trim().slice(0, 60);
    this.core.store.setSessionTitle(this.id, clean);
    this.rec.title = clean;
    if (this.rec.threadId) this.core.store.updateThread(`${this.rec.roomId}:${this.rec.threadId}`, { title: clean });
  }

  // ---------------------------------------------------------------- typing

  private typingTarget(): string | null | undefined {
    return this.isRouter ? this.pendingMentions[this.pendingMentions.length - 1] : this.rec.threadId;
  }

  private typingPulse(): void {
    if (this.typingTimer) this.core.chat.typing(this.rec.roomId, this.typingTarget(), true);
  }

  startTyping(): void {
    if (this.typingTimer || this.closed) return;
    const tick = () => this.core.chat.typing(this.rec.roomId, this.typingTarget(), true);
    tick();
    this.typingTimer = setInterval(tick, 4000);
  }

  stopTyping(): void {
    if (!this.typingTimer) return;
    clearInterval(this.typingTimer);
    this.typingTimer = undefined;
    this.core.chat.typing(this.rec.roomId, this.typingTarget(), false);
  }
}

export function approvalButtons(botUsername: string, id: string): RcAttachment[] {
  return [
    {
      actions: [
        { type: "button", text: "Approve", msg: `@${botUsername} !approve ${id}`, msg_in_chat_window: true, msg_processing_type: "sendMessage" },
        { type: "button", text: "Deny", msg: `@${botUsername} !deny ${id}`, msg_in_chat_window: true, msg_processing_type: "sendMessage" },
      ],
      button_alignment: "horizontal",
    },
  ];
}
