import type { AgentRuntime, OutboundEvent, OutputFile, RuntimeEvent, SessionSpec } from "./types";

interface FakeSession {
  spec: SessionSpec;
  events: RuntimeEvent[];
  pendingTools: { [id: string]: (result: string) => void };
  pendingConfirmations: { [id: string]: (result: "allow" | "deny") => void };
  queue: Promise<void>;
  interrupted: boolean;
  outputs: OutputFile[];
  archived: boolean;
  systemNotes: string[];
  attached: string[];
  /** Turns queued or running. */
  turns: number;
}

export interface FakeTurnContext {
  sessionId: string;
  spec: SessionSpec;
  text: string;
  systemNotes: string[];
  say(text: string): void;
  callTool(name: string, input: Record<string, unknown>): Promise<string>;
  askPermission(toolName: string, input: Record<string, unknown>): Promise<"allow" | "deny">;
  writeOutput(filename: string, content: string): void;
}

export type FakeScript = (ctx: FakeTurnContext) => Promise<void>;

/** Default behaviour: route like a channel session, echo like a worker, exercise tools on keywords. */
export const defaultFakeScript: FakeScript = async (ctx) => {
  const text = ctx.text;
  if (ctx.spec.profile === "router") {
    const lines = text.split("\n");
    let at = -1;
    for (let i = 0; i < lines.length; i++) if (/message id: \S+ .*MENTIONS YOU/.test(lines[i])) at = i;
    if (at < 0) {
      ctx.say("NO_REPLY");
      return;
    }
    const messageId = /message id: (\S+?)[ |\]]/.exec(lines[at])![1];
    const body = lines.slice(at + 1).join("\n");
    if (/\b(task|investigate|fix|build)\b/i.test(body)) {
      await ctx.callTool("start_working_session", { message_id: messageId, title: "handling the request", task: body.trim() });
    } else if (/\baccess\b/i.test(body)) {
      const access = await ctx.callTool("describe_access", {});
      await ctx.callTool("reply_in_thread", { message_id: messageId, text: access });
    } else {
      await ctx.callTool("reply_in_thread", { message_id: messageId, text: `(fake runtime) You said: ${body.trim().slice(0, 200)}` });
    }
    return;
  }
  ctx.say("On it.");
  if (/checklist/i.test(text)) {
    await ctx.callTool("update_checklist", {
      title: "Fake task",
      items: [
        { text: "Read the thread", status: "done" },
        { text: "Do the work", status: "in_progress" },
      ],
    });
    await ctx.callTool("update_checklist", {
      title: "Fake task",
      items: [
        { text: "Read the thread", status: "done" },
        { text: "Do the work", status: "done" },
      ],
    });
  }
  if (/\btitle\b/i.test(text)) await ctx.callTool("set_task_title", { title: "fake titled task" });
  if (/approval/i.test(text)) {
    const decision = await ctx.askPermission("bash", { command: "echo hello" });
    ctx.say(`Approval result: ${decision}`);
  }
  if (/routine/i.test(text) && /create/i.test(text)) {
    const r = await ctx.callTool("create_routine", {
      title: "Fake digest",
      schedule_cron: "0 9 * * 1-5",
      timezone: "Europe/Berlin",
      prompt: "Summarize yesterday.",
    });
    ctx.say(r);
  }
  if (/webhook/i.test(text) && /create/i.test(text)) {
    const r = await ctx.callTool("create_webhook_trigger", { title: "Fake webhook", prompt: "Report the payload." });
    ctx.say(r);
  }
  if (/crosspost/i.test(text)) {
    const m = /crosspost (#\S+)/i.exec(text);
    const r = await ctx.callTool("post_message", { channel: m ? m[1] : "#general", text: "Cross-posted by the fake runtime." });
    ctx.say(r);
  }
  if (/report/i.test(text)) ctx.writeOutput("report.md", "# Fake report\n");
  if (/\bslow\b/i.test(text)) await new Promise((r) => setTimeout(r, 300));
  const last = text.trim().split("\n").pop() || "";
  ctx.say(`(fake runtime) Done. Last message: ${last.slice(0, 300)}`);
};

let counter = 0;

/** In-memory stand-in for Managed Agents, emitting the same event shapes. */
export class FakeRuntime implements AgentRuntime {
  readonly name = "fake";
  readonly sessions: { [id: string]: FakeSession } = {};
  private clock = Date.parse("2026-01-01T00:00:00Z");
  private files: { [id: string]: Buffer } = {};
  readonly memoryStores: string[] = [];

  constructor(public script: FakeScript = defaultFakeScript) {}

  private now(): string {
    this.clock = Math.max(this.clock + 1, Date.now());
    return new Date(this.clock).toISOString();
  }

  private emit(id: string, ev: { type: string; [k: string]: any }): RuntimeEvent {
    const s = this.sessions[id];
    const at = this.now();
    const full = { id: `sevt_${++counter}`, created_at: at, processed_at: at, ...ev } as RuntimeEvent;
    s.events.push(full);
    return full;
  }

  session(id: string): FakeSession | undefined {
    return this.sessions[id];
  }

  /** Resolves when every queued turn has finished or is waiting on a tool result or approval. */
  async settled(timeoutMs = 5000): Promise<void> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      await new Promise((r) => setTimeout(r, 0));
      const busy = Object.keys(this.sessions).some((k) => {
        const s = this.sessions[k];
        return s.turns > 0 && !Object.keys(s.pendingTools).length && !Object.keys(s.pendingConfirmations).length;
      });
      if (!busy) return;
      if (Date.now() > end) throw new Error("fake runtime did not settle");
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  async ensureReady(): Promise<void> {}

  async createSession(spec: SessionSpec): Promise<string> {
    const id = `sesn_fake_${++counter}`;
    this.sessions[id] = {
      spec,
      events: [],
      pendingTools: {},
      pendingConfirmations: {},
      queue: Promise.resolve(),
      interrupted: false,
      outputs: [],
      archived: false,
      systemNotes: [],
      attached: [],
      turns: 0,
    };
    return id;
  }

  async send(sessionId: string, events: OutboundEvent[]): Promise<void> {
    const s = this.sessions[sessionId];
    if (!s) throw new Error(`unknown session ${sessionId}`);
    if (s.archived) throw new Error(`session ${sessionId} is archived`);
    for (const ev of events) {
      if (ev.type === "system.message") {
        s.systemNotes.push(ev.content.map((c) => c.text).join("\n"));
        this.emit(sessionId, { type: "system.message", content: ev.content });
      } else if (ev.type === "user.custom_tool_result") {
        this.emit(sessionId, { ...ev });
        const resolve = s.pendingTools[ev.custom_tool_use_id];
        delete s.pendingTools[ev.custom_tool_use_id];
        if (resolve) resolve(ev.content.map((c) => c.text).join("\n"));
      } else if (ev.type === "user.tool_confirmation") {
        this.emit(sessionId, { ...ev });
        const resolve = s.pendingConfirmations[ev.tool_use_id];
        delete s.pendingConfirmations[ev.tool_use_id];
        if (resolve) resolve(ev.result);
      } else if (ev.type === "user.interrupt") {
        s.interrupted = true;
        this.emit(sessionId, { type: "user.interrupt" });
        for (const k of Object.keys(s.pendingConfirmations)) {
          const r = s.pendingConfirmations[k];
          delete s.pendingConfirmations[k];
          r("deny");
        }
      } else if (ev.type === "user.message") {
        this.emit(sessionId, { ...ev });
        const text = ev.content
          .filter((c) => c.type === "text")
          .map((c) => (c as { text: string }).text)
          .join("\n");
        s.turns++;
        s.queue = s.queue
          .then(() => this.runTurn(sessionId, text))
          .catch(() => undefined)
          .then(() => {
            s.turns--;
          });
      }
    }
  }

  private async runTurn(sessionId: string, text: string): Promise<void> {
    const s = this.sessions[sessionId];
    s.interrupted = false;
    this.emit(sessionId, { type: "session.status_running" });
    const ctx: FakeTurnContext = {
      sessionId,
      spec: s.spec,
      text,
      systemNotes: s.systemNotes,
      say: (t) => {
        if (!s.interrupted) this.emit(sessionId, { type: "agent.message", content: [{ type: "text", text: t }] });
      },
      callTool: (name, input) =>
        new Promise<string>((resolve) => {
          if (s.interrupted) return resolve("interrupted");
          const ev = this.emit(sessionId, { type: "agent.custom_tool_use", name, input });
          s.pendingTools[ev.id] = resolve;
          this.emit(sessionId, { type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: [ev.id] } });
        }).then((r) => {
          if (!s.interrupted) this.emit(sessionId, { type: "session.status_running" });
          return r;
        }),
      askPermission: (toolName, input) =>
        new Promise<"allow" | "deny">((resolve) => {
          if (s.interrupted) return resolve("deny");
          const ev = this.emit(sessionId, { type: "agent.tool_use", name: toolName, input, evaluated_permission: "ask" });
          s.pendingConfirmations[ev.id] = resolve;
          this.emit(sessionId, { type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: [ev.id] } });
        }).then((r) => {
          if (!s.interrupted) this.emit(sessionId, { type: "session.status_running" });
          return r;
        }),
      writeOutput: (filename, content) => {
        const id = `file_fake_${++counter}`;
        this.files[id] = Buffer.from(content);
        s.outputs.push({ id, filename, size: content.length, mime: "text/markdown" });
      },
    };
    await this.script(ctx);
    this.emit(sessionId, { type: "session.usage", list_cost: { amount: String(s.events.filter((e) => e.type === "agent.message").length), currency: "USD" } });
    this.emit(sessionId, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
  }

  async listEvents(sessionId: string, since: string | null): Promise<RuntimeEvent[]> {
    const s = this.sessions[sessionId];
    if (!s) return [];
    return s.events.filter((ev) => !since || (ev.created_at || "") >= since);
  }

  async archive(sessionId: string): Promise<void> {
    const s = this.sessions[sessionId];
    if (s) s.archived = true;
  }

  async costCents(sessionId: string): Promise<number | null> {
    const s = this.sessions[sessionId];
    return s ? s.events.filter((e) => e.type === "agent.message").length : null;
  }

  async uploadFile(data: Buffer): Promise<string> {
    const id = `file_fake_${++counter}`;
    this.files[id] = data;
    return id;
  }

  async attachFile(sessionId: string, fileId: string, mountPath: string): Promise<void> {
    const s = this.sessions[sessionId];
    if (s) s.attached.push(`${fileId}:${mountPath}`);
  }

  async outputFiles(sessionId: string): Promise<OutputFile[]> {
    const s = this.sessions[sessionId];
    return s ? s.outputs : [];
  }

  async download(fileId: string): Promise<Buffer> {
    return this.files[fileId] || Buffer.alloc(0);
  }

  async createMemoryStore(name: string): Promise<string> {
    this.memoryStores.push(name);
    return `memstore_fake_${name}`;
  }

  async listMemories(): Promise<{ path: string; content?: string }[]> {
    return [];
  }

  traceUrl(): string | undefined {
    return undefined;
  }
}

let shared: FakeRuntime | undefined;

/** One fake per app process, so its sessions outlive a single event handler call. */
export function sharedFakeRuntime(): FakeRuntime {
  if (!shared) shared = new FakeRuntime();
  return shared;
}
