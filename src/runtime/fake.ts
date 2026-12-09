import type { AgentRuntime, OutboundEvent, OutputFile, RuntimeEvent, SessionSpec } from "./types.js";

interface FakeSession {
  spec: SessionSpec;
  events: RuntimeEvent[];
  listeners: Set<(ev: RuntimeEvent) => void>;
  pendingTools: Map<string, (result: string) => void>;
  pendingConfirmations: Map<string, (result: "allow" | "deny") => void>;
  queue: Promise<void>;
  interrupted: boolean;
  outputs: OutputFile[];
  archived: boolean;
  systemNotes: string[];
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
    const at = lines.findIndex((l) => /message id: \S+ .*MENTIONS YOU/.test(l));
    if (at < 0) {
      ctx.say("NO_REPLY");
      return;
    }
    const messageId = /message id: (\S+?)[ |\]]/.exec(lines[at])![1];
    const body = lines.slice(at + 1).join("\n");
    if (/\b(task|investigate|fix|build)\b/i.test(body)) {
      await ctx.callTool("start_working_session", { message_id: messageId, title: "handling the request", task: body.trim() });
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
  if (/approval/i.test(text)) {
    const decision = await ctx.askPermission("bash", { command: "echo hello" });
    ctx.say(`Approval result: ${decision}`);
  }
  if (/report/i.test(text)) ctx.writeOutput("report.md", "# Fake report\n");
  const last = text.trim().split("\n").pop() ?? "";
  ctx.say(`(fake runtime) Done. Last message: ${last.slice(0, 300)}`);
};

let counter = 0;

/** In-memory stand-in for Managed Agents, emitting the same event shapes. */
export class FakeRuntime implements AgentRuntime {
  readonly name = "fake";
  readonly sessions = new Map<string, FakeSession>();
  private clock = Date.parse("2026-01-01T00:00:00Z");
  private files = new Map<string, Buffer>();

  constructor(public script: FakeScript = defaultFakeScript) {}

  private now(): string {
    this.clock = Math.max(this.clock + 1, Date.now());
    return new Date(this.clock).toISOString();
  }

  private emit(id: string, ev: Omit<RuntimeEvent, "id" | "processed_at"> & { id?: string }): RuntimeEvent {
    const s = this.sessions.get(id)!;
    const full = { id: ev.id ?? `sevt_${++counter}`, processed_at: this.now(), ...ev } as RuntimeEvent;
    s.events.push(full);
    for (const l of s.listeners) l(full);
    return full;
  }

  async createSession(spec: SessionSpec): Promise<string> {
    const id = `sesn_fake_${++counter}`;
    this.sessions.set(id, {
      spec,
      events: [],
      listeners: new Set(),
      pendingTools: new Map(),
      pendingConfirmations: new Map(),
      queue: Promise.resolve(),
      interrupted: false,
      outputs: [],
      archived: false,
      systemNotes: [],
    });
    return id;
  }

  async send(sessionId: string, events: OutboundEvent[]): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`unknown session ${sessionId}`);
    for (const ev of events) {
      if (ev.type === "system.message") {
        s.systemNotes.push(ev.content.map((c) => c.text).join("\n"));
        this.emit(sessionId, { type: "system.message", content: ev.content });
      } else if (ev.type === "user.custom_tool_result") {
        this.emit(sessionId, { ...ev });
        s.pendingTools.get(ev.custom_tool_use_id)?.(ev.content.map((c) => c.text).join("\n"));
        s.pendingTools.delete(ev.custom_tool_use_id);
      } else if (ev.type === "user.tool_confirmation") {
        this.emit(sessionId, { ...ev });
        s.pendingConfirmations.get(ev.tool_use_id)?.(ev.result);
        s.pendingConfirmations.delete(ev.tool_use_id);
      } else if (ev.type === "user.interrupt") {
        s.interrupted = true;
        this.emit(sessionId, { type: "user.interrupt" });
      } else if (ev.type === "user.message") {
        this.emit(sessionId, { ...ev });
        const text = ev.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join("\n");
        s.queue = s.queue.then(() => this.runTurn(sessionId, text)).catch(() => undefined);
      }
    }
  }

  private async runTurn(sessionId: string, text: string): Promise<void> {
    const s = this.sessions.get(sessionId)!;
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
          s.pendingTools.set(ev.id, resolve);
          this.emit(sessionId, { type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: [ev.id] } });
        }).then((r) => {
          this.emit(sessionId, { type: "session.status_running" });
          return r;
        }),
      askPermission: (toolName, input) =>
        new Promise<"allow" | "deny">((resolve) => {
          const ev = this.emit(sessionId, { type: "agent.tool_use", name: toolName, input, evaluated_permission: "ask" });
          s.pendingConfirmations.set(ev.id, resolve);
          this.emit(sessionId, { type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: [ev.id] } });
        }),
      writeOutput: (filename, content) => {
        const id = `file_fake_${++counter}`;
        this.files.set(id, Buffer.from(content));
        s.outputs.push({ id, filename, size: content.length, mime: "text/markdown" });
      },
    };
    await this.script(ctx);
    this.emit(sessionId, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
  }

  async openStream(sessionId: string, signal: AbortSignal): Promise<AsyncIterable<RuntimeEvent>> {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`unknown session ${sessionId}`);
    const queue: RuntimeEvent[] = [];
    let wake: (() => void) | undefined;
    const listener = (ev: RuntimeEvent) => {
      queue.push(ev);
      wake?.();
    };
    s.listeners.add(listener); // registered now: nothing emitted after this point is lost
    const onAbort = () => wake?.();
    signal.addEventListener("abort", onAbort);
    async function* iterate(): AsyncIterable<RuntimeEvent> {
      try {
        while (!signal.aborted) {
          if (!queue.length) await new Promise<void>((r) => (wake = r));
          wake = undefined;
          while (queue.length && !signal.aborted) yield queue.shift()!;
        }
      } finally {
        s!.listeners.delete(listener);
        signal.removeEventListener("abort", onAbort);
      }
    }
    return iterate();
  }

  async *history(sessionId: string, since?: string | null): AsyncIterable<RuntimeEvent> {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    for (const ev of [...s.events]) if (!since || (ev.processed_at ?? "") >= since) yield ev;
  }

  async archive(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (s) s.archived = true;
  }

  async costCents(sessionId: string): Promise<number | null> {
    const s = this.sessions.get(sessionId);
    return s ? s.events.filter((e) => e.type === "agent.message").length : null;
  }

  async uploadFile(data: Buffer): Promise<string> {
    const id = `file_fake_${++counter}`;
    this.files.set(id, data);
    return id;
  }

  async attachFile(): Promise<void> {}

  async outputFiles(sessionId: string): Promise<OutputFile[]> {
    return this.sessions.get(sessionId)?.outputs ?? [];
  }

  async download(fileId: string): Promise<Buffer> {
    return this.files.get(fileId) ?? Buffer.alloc(0);
  }

  async createMemoryStore(name: string): Promise<string> {
    return `memstore_fake_${name}`;
  }

  async listMemories(): Promise<{ path: string; content?: string }[]> {
    return [];
  }

  traceUrl(): string | undefined {
    return undefined;
  }
}
