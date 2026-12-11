import { loadConfig, type AppConfig } from "../../app/src/config/config";
import { S, type SettingId } from "../../app/src/config/settings";
import { buildCore, type Core } from "../../app/src/core/core";
import { resetShared } from "../../app/src/core/shared";
import { FakeRuntime, defaultFakeScript, type FakeScript } from "../../app/src/runtime/fake";
import type { ChatMessage, HttpClient } from "../../app/src/ports";
import { FakeChat, FakeScheduler, MemoryKV, MemoryLog } from "./fakes";

export interface HarnessOptions {
  /** App settings by ID; runtime defaults to fake and intro to short. */
  settings?: Partial<Record<SettingId, unknown>>;
  /** The advanced configuration JSON (object or raw text). */
  advanced?: unknown;
  script?: FakeScript;
}

export interface Harness {
  config: AppConfig;
  chat: FakeChat;
  kv: MemoryKV;
  scheduler: FakeScheduler;
  runtime: FakeRuntime;
  log: MemoryLog;
  /** A core built fresh, the way each Apps-Engine call builds one. */
  readonly core: Core;
  /** Hand a message to the router (IPostMessageSent), then let everything settle. */
  send(msg: ChatMessage, opts?: { jobs?: boolean }): Promise<void>;
  /** Poll sessions, answer tools and run scheduled jobs until nothing is left to do. */
  drain(opts?: { jobs?: boolean }): Promise<void>;
  /** Poll without waiting for turns to finish, until fn returns something truthy. */
  pollUntil<T>(fn: () => T | undefined | null | false, timeoutMs?: number): Promise<T>;
  /** All text sent to a fake session as user messages. */
  sent(sessionId: string): string;
}

const noHttp: HttpClient = {
  async request() {
    throw new Error("no network in tests");
  },
};

export function harness(opts: HarnessOptions = {}): Harness {
  resetShared();
  const settings: Partial<Record<SettingId, unknown>> = { [S.runtime]: "fake", [S.intro]: "short", ...opts.settings };
  if (opts.advanced !== undefined) settings[S.advanced] = typeof opts.advanced === "string" ? opts.advanced : JSON.stringify(opts.advanced);
  const config = loadConfig((id) => settings[id]);

  const chat = new FakeChat();
  chat.addUser({ id: "U_ALICE", username: "alice", name: "Alice" });
  chat.addUser({ id: "U_BOB", username: "bob", name: "Bob" });
  chat.addUser({ id: "U_GINA", username: "gina", roles: ["guest"] });
  chat.addUser({ id: "U_ADMIN", username: "root", roles: ["admin", "user"] });
  chat.addUser({ id: "U_CI", username: "ci-bot", roles: ["bot"], type: "bot" });
  chat.addRoom({ id: "GENERAL", type: "c", name: "general" });
  chat.addRoom({ id: "ANNOUNCE", type: "c", name: "announcements" });
  chat.addRoom({ id: "SECRET", type: "p", name: "secret" });
  chat.addRoom({ id: "DM_ALICE", type: "d", usernames: ["alice"] });
  chat.addRoom({ id: "GDM", type: "d", usernames: ["alice", "bob"] });
  chat.addRoom({ id: "RANDOM", type: "c", name: "random" }, false);

  const kv = new MemoryKV();
  const scheduler = new FakeScheduler();
  const runtime = new FakeRuntime(opts.script || defaultFakeScript);
  const log = new MemoryLog();
  const build = () => buildCore({ appId: "app-test", config, kv, chat, http: noHttp, log, scheduler, runtime });

  const h: Harness = {
    config,
    chat,
    kv,
    scheduler,
    runtime,
    log,
    get core() {
      return build();
    },
    async send(msg, o = {}) {
      await build().router.onMessage(structuredClone(msg));
      await h.drain(o);
    },
    async drain(o = {}) {
      const jobs = o.jobs !== false;
      for (let i = 0; i < 200; i++) {
        await runtime.settled();
        let work = false;
        if (jobs && scheduler.jobs.length) {
          for (const j of scheduler.jobs.splice(0)) {
            const core = build();
            if (j.kind === "ambient") await core.router.flushAmbient(j.id);
            else await core.routines.flushFollow(j.id);
          }
          work = true;
        }
        if ((await build().sessions.pollAllOnce()) > 0) work = true;
        if (!work) return;
      }
      throw new Error("drain did not settle");
    },
    async pollUntil(fn, timeoutMs = 3000) {
      const end = Date.now() + timeoutMs;
      for (;;) {
        await build().sessions.pollAllOnce();
        const v = fn();
        if (v) return v as any;
        if (Date.now() > end) throw new Error("condition not met");
        await new Promise((r) => setTimeout(r, 10));
      }
    },
    sent(sessionId) {
      const s = runtime.session(sessionId);
      if (!s) return "";
      return s.events
        .filter((e) => e.type === "user.message")
        .map((e) => (e.content as { type: string; text?: string }[]).map((c) => c.text || "").join(""))
        .join("\n---\n");
    },
  };
  return h;
}
