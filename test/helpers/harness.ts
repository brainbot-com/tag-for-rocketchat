import { vi } from "vitest";
import { parseConfig, type Config } from "../../src/config.js";
import { Store } from "../../src/store/db.js";
import { Chat } from "../../src/core/chat.js";
import { SessionManager } from "../../src/core/sessions.js";
import { ToolExecutor } from "../../src/core/tools.js";
import { RoutineEngine } from "../../src/core/routines.js";
import { Bridge } from "../../src/core/bridge.js";
import type { Core } from "../../src/core/context.js";
import { FakeRuntime, type FakeScript } from "../../src/runtime/fake.js";
import { FakeRc } from "./fake-rc.js";
import type { RcMessage, RcUser } from "../../src/rocketchat/types.js";

export interface Harness {
  config: Config;
  rc: FakeRc;
  runtime: FakeRuntime;
  core: Core;
  bridge: Bridge;
  alice: RcUser;
  bob: RcUser;
  /** Hand a message to the bridge as the realtime stream would. */
  send(msg: RcMessage): Promise<void>;
  waitFor<T>(fn: () => T | undefined | false | null, timeout?: number): Promise<T>;
  close(): void;
}

export async function harness(overrides: Record<string, unknown> = {}, script?: FakeScript): Promise<Harness> {
  const config = parseConfig({
    rocketchat: { url: "http://rc.test", username: "claude", password: "x" },
    runtime: "fake",
    storage: { path: ":memory:" },
    sessions: { streamIdleCloseSeconds: 1 },
    ambient: { debounceSeconds: 0.05 },
    intro: "short",
    ...overrides,
  });
  const rc = new FakeRc();
  const alice = rc.addUser({ _id: "U_ALICE", username: "alice", roles: ["user"], type: "user" });
  const bob = rc.addUser({ _id: "U_BOB", username: "bob", roles: ["user"], type: "user" });
  rc.addUser({ _id: "U_GUEST", username: "gina", roles: ["guest"], type: "user" });
  rc.addRoom({ _id: "GENERAL", t: "c", name: "general" });
  rc.addRoom({ _id: "ANNOUNCE", t: "c", name: "announcements" });
  rc.addRoom({ _id: "SECRET", t: "p", name: "secret" });
  rc.addRoom({ _id: "DM_ALICE", t: "d", usernames: ["claude", "alice"], uids: ["BOTID", "U_ALICE"] });

  const store = new Store(":memory:");
  const chat = new Chat(rc.asRest(), undefined, rc.bot._id, rc.bot.username, "Claude", false, "https://chat.example.com");
  const runtime = new FakeRuntime(script);
  const sessions = new SessionManager();
  const tools = new ToolExecutor();
  const routines = new RoutineEngine();
  const core: Core = { config, store, chat, runtime, sessions, tools, routines };
  sessions.attach(core);
  tools.attach(core);
  routines.attach(core);
  await chat.loadMemberships();
  const bridge = new Bridge(core);
  return {
    config,
    rc,
    runtime,
    core,
    bridge,
    alice,
    bob,
    async send(msg) {
      bridge.onMessage(structuredClone(msg));
      await bridge.idle();
    },
    waitFor: (fn, timeout = 3000) =>
      vi.waitFor(
        () => {
          const v = fn();
          if (!v) throw new Error("condition not met yet");
          return v as any;
        },
        { timeout, interval: 10 },
      ),
    close() {
      routines.stop();
      for (const s of store.activeSessions()) sessions.existingPump(s.id)?.shutdown();
      store.close();
    },
  };
}
