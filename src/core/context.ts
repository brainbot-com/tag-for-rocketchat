import type { Config } from "../config.js";
import type { Store } from "../store/db.js";
import type { AgentRuntime } from "../runtime/types.js";
import type { Chat } from "./chat.js";
import type { SessionManager } from "./sessions.js";
import type { ToolExecutor } from "./tools.js";
import type { RoutineEngine } from "./routines.js";

/** Everything the core modules share. Built once in index.ts. */
export interface Core {
  config: Config;
  store: Store;
  chat: Chat;
  runtime: AgentRuntime;
  sessions: SessionManager;
  tools: ToolExecutor;
  routines: RoutineEngine;
}
