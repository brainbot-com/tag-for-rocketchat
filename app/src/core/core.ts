import type { AppConfig } from "../config/config";
import type { Chat, HttpClient, KV, Log, Scheduler } from "../ports";
import { Store } from "../store";
import type { AgentRuntime } from "../runtime/types";
import { ManagedAgentsRuntime } from "../runtime/managed-agents";
import { sharedFakeRuntime } from "../runtime/fake";
import { SessionManager } from "./sessions";
import { ToolExecutor } from "./tools";
import { RoutineEngine } from "./routines";
import { MessageRouter } from "./router";
import { CommandRunner } from "./commands";
import { Interactions } from "./interactions";

/** Everything one call into the app works with. Built per call around that call's accessors. */
export interface Core {
  appId: string;
  config: AppConfig;
  store: Store;
  chat: Chat;
  runtime: AgentRuntime;
  log: Log;
  scheduler: Scheduler;
  sessions: SessionManager;
  tools: ToolExecutor;
  routines: RoutineEngine;
  router: MessageRouter;
  commands: CommandRunner;
  interactions: Interactions;
  /** Base URL of the webhook routine endpoint (".../routines"). */
  webhookBase(): Promise<string>;
}

export interface CoreDeps {
  appId: string;
  config: AppConfig;
  kv: KV;
  chat: Chat;
  http: HttpClient;
  log: Log;
  scheduler: Scheduler;
  /** Tests pass their own runtime. */
  runtime?: AgentRuntime;
}

export function makeRuntime(deps: { config: AppConfig; kv: KV; http: HttpClient; log: Log }): AgentRuntime {
  const { config } = deps;
  if (config.runtime === "fake") return sharedFakeRuntime();
  return new ManagedAgentsRuntime(
    deps.http,
    deps.kv,
    {
      apiKey: config.apiKey,
      defaultModel: config.defaultModel,
      consoleWorkspace: config.consoleWorkspace,
      environment: config.environment,
    },
    deps.log,
  );
}

export function buildCore(deps: CoreDeps): Core {
  const core = {
    appId: deps.appId,
    config: deps.config,
    store: new Store(deps.kv),
    chat: deps.chat,
    runtime: deps.runtime || makeRuntime(deps),
    log: deps.log,
    scheduler: deps.scheduler,
    async webhookBase(): Promise<string> {
      const site = (await deps.chat.siteUrl()).replace(/\/+$/, "");
      return `${site}/api/apps/public/${deps.appId}/routines`;
    },
  } as Core;
  core.sessions = new SessionManager(core);
  core.tools = new ToolExecutor(core);
  core.routines = new RoutineEngine(core);
  core.router = new MessageRouter(core);
  core.commands = new CommandRunner(core);
  core.interactions = new Interactions(core);
  return core;
}
