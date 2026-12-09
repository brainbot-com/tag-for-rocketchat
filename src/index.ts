import Anthropic from "@anthropic-ai/sdk";
import { loadConfig, type Config } from "./config.js";
import { Store } from "./store/db.js";
import { RocketChatRest } from "./rocketchat/rest.js";
import { RocketChatRealtime } from "./rocketchat/realtime.js";
import { Chat } from "./core/chat.js";
import { SessionManager } from "./core/sessions.js";
import { ToolExecutor } from "./core/tools.js";
import { RoutineEngine } from "./core/routines.js";
import { Bridge } from "./core/bridge.js";
import type { Core } from "./core/context.js";
import type { AgentRuntime } from "./runtime/types.js";
import { FakeRuntime } from "./runtime/fake.js";
import { ManagedAgentsRuntime, ensureAnthropicResources } from "./runtime/managed-agents.js";
import { startHttp } from "./admin/http.js";
import { log } from "./log.js";

async function loginWithRetry(rest: RocketChatRest): Promise<Awaited<ReturnType<RocketChatRest["login"]>>> {
  let delay = 2000;
  for (;;) {
    try {
      return await rest.login();
    } catch (err) {
      log.warn("Rocket.Chat login failed, retrying", { err: String(err), inMs: delay });
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 60_000);
    }
  }
}

async function makeRuntime(config: Config): Promise<AgentRuntime> {
  if (config.runtime === "fake") {
    log.warn("using the fake runtime: no model calls are made");
    return new FakeRuntime();
  }
  const client = new Anthropic();
  // Creates the environment and agents on first start; updates agents when their definition changed.
  const state = await ensureAnthropicResources(client, config);
  return new ManagedAgentsRuntime(client, state, config.anthropic.consoleWorkspace);
}

export async function main(): Promise<void> {
  const config = loadConfig(process.env.CONFIG_PATH ?? "config.yaml");
  const store = new Store(config.storage.path);
  const rc = config.rocketchat;
  const rest = new RocketChatRest(rc.url, { username: rc.username, password: rc.password, userId: rc.userId, authToken: rc.authToken });
  const me = await loginWithRetry(rest);
  log.info("logged in to Rocket.Chat", { username: me.username, url: rc.url });

  const realtime = new RocketChatRealtime(rc.url, rest.userId, rest.authToken);
  const chat = new Chat(rest, realtime, me._id, me.username, rc.displayName, rc.useAliases, rc.publicUrl);
  const runtime = await makeRuntime(config);
  const sessions = new SessionManager();
  const tools = new ToolExecutor();
  const routines = new RoutineEngine();
  const core: Core = { config, store, chat, runtime, sessions, tools, routines };
  sessions.attach(core);
  tools.attach(core);
  routines.attach(core);
  const bridge = new Bridge(core);

  let connected = false;
  realtime.on("message", (m) => bridge.onMessage(m));
  realtime.on("deleted", (e) => bridge.onDeleted(e));
  realtime.on("subscription", (action, sub) => bridge.onSubscription(action, sub));
  realtime.on("ready", () => {
    connected = true;
    chat.loadMemberships().catch((err) => log.warn("membership refresh failed", String(err)));
  });
  realtime.on("disconnected", () => (connected = false));

  await chat.loadMemberships();
  realtime.start();
  await sessions.resume();
  routines.start();
  const sweep = setInterval(() => sessions.sweepApprovals().catch((err) => log.warn("approval sweep failed", String(err))), 60_000);
  const server = startHttp(core, () => ({ rocketchat: connected, runtime: runtime.name, activeSessions: store.activeSessions().length }));

  const shutdown = (signal: string) => {
    log.info("shutting down", { signal });
    clearInterval(sweep);
    routines.stop();
    realtime.stop();
    server.close();
    for (const s of store.activeSessions()) sessions.existingPump(s.id)?.shutdown();
    store.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  log.info("bridge running", { runtime: runtime.name, rooms: chat.memberRooms.size });
}

main().catch((err) => {
  log.error("fatal", err);
  process.exit(1);
});
