import Anthropic, { toFile } from "@anthropic-ai/sdk";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Config } from "../config.js";
import { log } from "../log.js";
import { agentDefinition, buildMcpServers, buildTools, definitionHash, type Profile } from "./agent-def.js";
import type { AgentRuntime, OutboundEvent, OutputFile, RuntimeEvent, SessionSpec } from "./types.js";

export interface AnthropicState {
  environmentId?: string;
  agents: Partial<Record<Profile, { id: string; version: number; hash: string }>>;
}

export function readState(path: string): AnthropicState {
  if (!existsSync(path)) return { agents: {} };
  return JSON.parse(readFileSync(path, "utf8")) as AnthropicState;
}

export function writeState(path: string, state: AnthropicState): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(state, null, 2) + "\n");
}

/**
 * Create the environment and the two agents once, persist their IDs, and update an
 * agent in place (new version) when its definition in code changed. Never creates
 * an agent when one is already recorded.
 */
export async function ensureAnthropicResources(client: Anthropic, config: Config): Promise<AnthropicState> {
  const path = config.anthropic.stateFile;
  const state = readState(path);
  const envCfg = config.anthropic.environment;
  if (!state.environmentId) {
    const env = await client.beta.environments.create({
      name: envCfg.name,
      config: {
        type: "cloud",
        networking:
          envCfg.networking === "unrestricted"
            ? { type: "unrestricted" }
            : {
                type: "limited",
                allow_package_managers: envCfg.allowPackageManagers,
                allow_mcp_servers: envCfg.allowMcpServers,
                allowed_hosts: envCfg.allowedHosts,
              },
      },
    } as any);
    state.environmentId = env.id;
    writeState(path, state);
    log.info("created Managed Agents environment", { id: env.id });
  }
  for (const profile of ["router", "worker"] as Profile[]) {
    const def = agentDefinition(profile, config.anthropic.defaultModel);
    const hash = definitionHash(def);
    const cur = state.agents[profile];
    if (!cur) {
      const agent = await client.beta.agents.create(def as any);
      state.agents[profile] = { id: agent.id, version: agent.version, hash };
      writeState(path, state);
      log.info(`created ${profile} agent`, { id: agent.id, version: agent.version });
    } else if (cur.hash !== hash) {
      const agent = await client.beta.agents.update(cur.id, def as any);
      state.agents[profile] = { id: agent.id, version: agent.version, hash };
      writeState(path, state);
      log.info(`updated ${profile} agent`, { id: agent.id, version: agent.version });
    }
  }
  return state;
}

export class ManagedAgentsRuntime implements AgentRuntime {
  readonly name = "managed-agents";

  constructor(
    private readonly client: Anthropic,
    private readonly state: AnthropicState,
    private readonly consoleWorkspace: string,
  ) {}

  async createSession(spec: SessionSpec): Promise<string> {
    const agent = this.state.agents[spec.profile];
    if (!agent || !this.state.environmentId) throw new Error("Managed Agents resources missing: run `npm run setup`");
    const model: Record<string, unknown> = { id: spec.model, effort: spec.effort };
    if (spec.fast) model.speed = "fast";
    const resources: any[] = [
      ...spec.repositories.map((r) => ({
        type: "github_repository",
        url: r.url,
        authorization_token: r.token,
        ...(r.mountPath ? { mount_path: r.mountPath } : {}),
        ...(r.branch ? { checkout: { type: "branch", name: r.branch } } : {}),
      })),
      ...spec.memory.map((m) => ({ type: "memory_store", memory_store_id: m.storeId, access: m.access, instructions: m.instructions })),
    ];
    const params: any = {
      agent: {
        type: "agent_with_overrides",
        id: agent.id,
        model,
        tools: buildTools(spec.profile, spec),
        mcp_servers: buildMcpServers(spec.profile, spec),
        ...(spec.skills.length ? { skills: spec.skills } : {}),
      },
      environment_id: spec.environmentId ?? this.state.environmentId,
      title: spec.title.slice(0, 200),
      metadata: spec.metadata,
    };
    if (resources.length) params.resources = resources;
    if (spec.vaultIds.length) params.vault_ids = spec.vaultIds;
    if (spec.budgetCents) params.budget = { type: "limit", max_list_cost: { amount: String(Math.round(spec.budgetCents)), currency: "USD" } };
    const session = await this.client.beta.sessions.create(params);
    log.info("session created", { id: session.id, profile: spec.profile, trace: this.traceUrl(session.id) });
    return session.id;
  }

  async send(sessionId: string, events: OutboundEvent[]): Promise<void> {
    await this.client.beta.sessions.events.send(sessionId, { events: events as any });
  }

  async openStream(sessionId: string, signal: AbortSignal): Promise<AsyncIterable<RuntimeEvent>> {
    // Awaiting the SDK call returns once the SSE response headers arrived (connected).
    const stream = await this.client.beta.sessions.events.stream(sessionId, {}, { signal });
    async function* iterate(): AsyncIterable<RuntimeEvent> {
      const onAbort = () => stream.controller.abort();
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        for await (const ev of stream) yield ev as unknown as RuntimeEvent;
      } catch (err) {
        if (!signal.aborted) throw err;
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    }
    return iterate();
  }

  async *history(sessionId: string, since?: string | null): AsyncIterable<RuntimeEvent> {
    const params: any = { limit: 1000 };
    if (since) params["created_at[gte]"] = since;
    for await (const ev of this.client.beta.sessions.events.list(sessionId, params)) yield ev as unknown as RuntimeEvent;
  }

  async archive(sessionId: string): Promise<void> {
    // The SSE idle event can precede the queryable status; wait for it to settle.
    for (let i = 0; i < 10; i++) {
      const s = await this.client.beta.sessions.retrieve(sessionId);
      if (s.status !== "running") break;
      await new Promise((r) => setTimeout(r, 300));
    }
    await this.client.beta.sessions.archive(sessionId);
  }

  async costCents(sessionId: string): Promise<number | null> {
    const s = await this.client.beta.sessions.retrieve(sessionId);
    const amount = (s as any).usage?.list_cost?.amount;
    return amount == null ? null : Number(amount);
  }

  async uploadFile(data: Buffer, filename: string, mime: string): Promise<string> {
    const file = await this.client.beta.files.upload({ file: await toFile(data, filename, { type: mime }) });
    return file.id;
  }

  async attachFile(sessionId: string, fileId: string, mountPath: string): Promise<void> {
    await this.client.beta.sessions.resources.add(sessionId, { type: "file", file_id: fileId, mount_path: mountPath });
  }

  async outputFiles(sessionId: string): Promise<OutputFile[]> {
    const out: OutputFile[] = [];
    for await (const f of this.client.beta.files.list({ scope_id: sessionId, betas: ["managed-agents-2026-04-01"] } as any)) {
      out.push({ id: f.id, filename: f.filename, size: f.size_bytes, mime: (f as any).mime_type });
    }
    return out;
  }

  async download(fileId: string): Promise<Buffer> {
    const res = await this.client.beta.files.download(fileId);
    return Buffer.from(await res.arrayBuffer());
  }

  async createMemoryStore(name: string, description: string): Promise<string> {
    const store = await this.client.beta.memoryStores.create({ name, description } as any);
    return store.id;
  }

  async listMemories(storeId: string): Promise<{ path: string; content?: string; size?: number }[]> {
    const out: { path: string; content?: string; size?: number }[] = [];
    for await (const m of this.client.beta.memoryStores.memories.list(storeId, { path_prefix: "/", view: "full" } as any)) {
      const mem = m as any;
      if (mem.type === "memory") out.push({ path: mem.path, content: mem.content, size: mem.content_size_bytes });
    }
    return out;
  }

  traceUrl(sessionId: string): string {
    return `https://platform.claude.com/workspaces/${this.consoleWorkspace}/sessions/${sessionId}`;
  }
}
