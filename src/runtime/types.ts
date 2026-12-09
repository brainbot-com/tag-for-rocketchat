import type { Effort, McpServerConfig, SkillConfig } from "../config.js";

/** Events as Managed Agents emits them; only the fields the bridge reads are typed. */
export interface RuntimeEvent {
  id: string;
  type: string;
  processed_at?: string | null;
  [key: string]: any;
}

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } }
  | { type: "document"; source: { type: "base64"; media_type: string; data: string } };

export type OutboundEvent =
  | { type: "user.message"; content: ContentBlock[] }
  | { type: "system.message"; content: { type: "text"; text: string }[] }
  | { type: "user.custom_tool_result"; custom_tool_use_id: string; content: { type: "text"; text: string }[]; is_error?: boolean }
  | { type: "user.tool_confirmation"; tool_use_id: string; result: "allow" | "deny"; deny_message?: string }
  | { type: "user.interrupt" };

export interface MemoryAttachment {
  storeId: string;
  access: "read_write" | "read_only";
  instructions: string;
}

export interface RepositoryAttachment {
  url: string;
  token: string;
  branch?: string;
  mountPath?: string;
}

export interface SessionSpec {
  profile: "router" | "worker";
  title: string;
  model: string;
  effort: Effort;
  fast: boolean;
  environmentId?: string;
  mcpServers: McpServerConfig[];
  skills: SkillConfig[];
  webSearch: boolean;
  webFetch: boolean;
  webAllowedDomains: string[];
  vaultIds: string[];
  repositories: RepositoryAttachment[];
  memory: MemoryAttachment[];
  budgetCents?: number;
  metadata: Record<string, string>;
}

export interface OutputFile {
  id: string;
  filename: string;
  size: number;
  mime?: string;
}

/**
 * What the bridge needs from an agent runtime. The production implementation is
 * Claude Managed Agents; a scripted fake exists for tests and local demos.
 */
export interface AgentRuntime {
  readonly name: string;
  createSession(spec: SessionSpec): Promise<string>;
  send(sessionId: string, events: OutboundEvent[]): Promise<void>;
  /**
   * Open the live event stream. Resolves once connected, so events emitted after the
   * promise resolves are never missed. Aborting the signal ends the iteration.
   */
  openStream(sessionId: string, signal: AbortSignal): Promise<AsyncIterable<RuntimeEvent>>;
  /** Persisted events, oldest first, optionally from a processed_at timestamp on. */
  history(sessionId: string, since?: string | null): AsyncIterable<RuntimeEvent>;
  archive(sessionId: string): Promise<void>;
  /** Cumulative list-price cost of the session in US cents, when known. */
  costCents(sessionId: string): Promise<number | null>;
  uploadFile(data: Buffer, filename: string, mime: string): Promise<string>;
  attachFile(sessionId: string, fileId: string, mountPath: string): Promise<void>;
  outputFiles(sessionId: string): Promise<OutputFile[]>;
  download(fileId: string): Promise<Buffer>;
  createMemoryStore(name: string, description: string): Promise<string>;
  listMemories(storeId: string): Promise<{ path: string; content?: string; size?: number }[]>;
  traceUrl(sessionId: string): string | undefined;
}

/** Models that accept mid-conversation `system.message` events. */
export function supportsSystemMessages(model: string): boolean {
  return /^claude-(fable|mythos)-|^claude-opus-5|^claude-opus-4-8|^claude-sonnet-5-5|^claude-haiku-5-5/.test(model);
}
