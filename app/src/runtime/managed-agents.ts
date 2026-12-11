import type { HttpClient, HttpResponse, KV, Log } from "../ports";
import { agentDefinition, buildMcpServers, buildTools, definitionHash, type Profile } from "./agent-def";
import { RuntimeError, type AgentRuntime, type OutboundEvent, type OutputFile, type RuntimeEvent, type SessionSpec } from "./types";

const API = "https://api.anthropic.com";
const VERSION = "2026-10-21";
const BETA_AGENTS = "managed-agents-2026-04-01";
const BETA_MEMORY = "agent-memory-2026-07-22";
const RESOURCES_KEY = "anthropic:resources";

export interface AnthropicResources {
  environmentId?: string;
  agents: { [P in Profile]?: { id: string; version: number; hash: string } };
}

export interface ManagedAgentsOptions {
  apiKey: string;
  defaultModel: string;
  consoleWorkspace: string;
  environment: { id?: string; networking: "limited" | "unrestricted"; allowedHosts: string[] };
}

interface CallOptions {
  json?: unknown;
  body?: Buffer;
  contentType?: string;
  query?: Record<string, string | number | undefined>;
  /** Beta header to send; null for none. Defaults to the Managed Agents beta. */
  beta?: string | null;
  binary?: boolean;
  timeoutMs?: number;
}

/** Shared across calls so concurrent first messages don't create duplicate agents. */
let ensuring: Promise<void> | undefined;
let ensuredFor: string | undefined;
/** Cleared when the events list rejects the created_at filter (then the pump dedups). */
let sinceFilterWorks = true;

export function resetEnsureCache(): void {
  ensuring = undefined;
  ensuredFor = undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function multipart(fields: { name: string; filename: string; mime: string; data: Buffer }): { body: Buffer; contentType: string } {
  const boundary = `----claudetag${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
  const safeName = fields.filename.replace(/["\r\n]/g, "_");
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${fields.name}"; filename="${safeName}"\r\nContent-Type: ${fields.mime}\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return { body: Buffer.concat([head, fields.data, tail]), contentType: `multipart/form-data; boundary=${boundary}` };
}

/** Claude Managed Agents over plain HTTPS (Rocket.Chat's HTTP accessor in production). */
export class ManagedAgentsRuntime implements AgentRuntime {
  readonly name = "managed-agents";

  constructor(
    private readonly http: HttpClient,
    private readonly kv: KV,
    private readonly opts: ManagedAgentsOptions,
    private readonly log: Log,
  ) {}

  private async call(method: "GET" | "POST" | "DELETE" | "PATCH", path: string, o: CallOptions = {}): Promise<any> {
    if (!this.opts.apiKey) throw new RuntimeError("The Anthropic API key is not set in the app settings.", 401, "configuration_error");
    const headers: Record<string, string> = { "x-api-key": this.opts.apiKey, "anthropic-version": VERSION };
    const beta = o.beta === undefined ? BETA_AGENTS : o.beta;
    if (beta) headers["anthropic-beta"] = beta;
    if (o.json !== undefined) headers["content-type"] = "application/json";
    if (o.contentType) headers["content-type"] = o.contentType;
    let last: HttpResponse | undefined;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        last = await this.http.request(method, API + path, {
          headers,
          json: o.json,
          body: o.body,
          query: o.query,
          binary: o.binary,
          timeoutMs: o.timeoutMs || 20000,
        });
      } catch (err) {
        if (attempt === 3) throw new RuntimeError(`Network error calling Anthropic: ${String((err as Error).message || err)}`, 0, "network_error");
        await sleep(500 * (attempt + 1));
        continue;
      }
      if (last.status === 429 || last.status >= 500) {
        if (attempt === 3) break;
        const retryAfter = Number(last.headers["retry-after"]);
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 10) * 1000 : 750 * Math.pow(2, attempt));
        continue;
      }
      break;
    }
    const res = last!;
    if (res.status >= 400) {
      let message = res.text.slice(0, 500);
      let type: string | undefined;
      try {
        const body = JSON.parse(res.text);
        message = (body && body.error && body.error.message) || message;
        type = body && body.error && body.error.type;
      } catch {
        // not JSON
      }
      throw new RuntimeError(`Anthropic API ${method} ${path} failed (${res.status}): ${message}`, res.status, type);
    }
    if (o.binary) return res.data || Buffer.from(res.text || "");
    if (!res.text) return {};
    try {
      return JSON.parse(res.text);
    } catch {
      return {};
    }
  }

  // ------------------------------------------------------------------ setup

  async resources(): Promise<AnthropicResources> {
    return (await this.kv.get<AnthropicResources>(RESOURCES_KEY)) || { agents: {} };
  }

  /**
   * Create the environment and the two agents once and store their IDs; update an agent
   * in place (new version) when its definition in code changed.
   */
  ensureReady(): Promise<void> {
    const marker = `${this.opts.apiKey.slice(-8)}:${this.opts.defaultModel}`;
    if (ensuring && ensuredFor === marker) return ensuring;
    ensuredFor = marker;
    ensuring = this.doEnsure().catch((err) => {
      ensuring = undefined;
      throw err;
    });
    return ensuring;
  }

  private async doEnsure(): Promise<void> {
    const state = await this.resources();
    if (!state.environmentId && !this.opts.environment.id) {
      const env = this.opts.environment;
      const created = await this.call("POST", "/v1/environments", {
        json: {
          name: "rocketchat-claude",
          config: {
            type: "cloud",
            networking:
              env.networking === "unrestricted"
                ? { type: "unrestricted" }
                : { type: "limited", allow_package_managers: true, allow_mcp_servers: true, allowed_hosts: env.allowedHosts },
          },
        },
      });
      state.environmentId = created.id;
      await this.kv.put(RESOURCES_KEY, state);
      this.log.info("created Managed Agents environment", created.id);
    }
    for (const profile of ["router", "worker"] as Profile[]) {
      const def = agentDefinition(profile, this.opts.defaultModel);
      const hash = definitionHash(def);
      const cur = state.agents[profile];
      if (!cur) {
        const agent = await this.call("POST", "/v1/agents", { json: def });
        state.agents[profile] = { id: agent.id, version: agent.version, hash };
        await this.kv.put(RESOURCES_KEY, state);
        this.log.info(`created ${profile} agent`, agent.id);
      } else if (cur.hash !== hash) {
        const agent = await this.call("POST", `/v1/agents/${cur.id}`, { json: def });
        state.agents[profile] = { id: agent.id || cur.id, version: agent.version || cur.version, hash };
        await this.kv.put(RESOURCES_KEY, state);
        this.log.info(`updated ${profile} agent`, cur.id);
      }
    }
  }

  // ------------------------------------------------------------------ sessions

  async createSession(spec: SessionSpec): Promise<string> {
    await this.ensureReady();
    const state = await this.resources();
    const agent = state.agents[spec.profile];
    const environmentId = spec.environmentId || this.opts.environment.id || state.environmentId;
    if (!agent || !environmentId) throw new RuntimeError("Managed Agents resources are missing.", 500, "configuration_error");
    const model: Record<string, unknown> = { id: spec.model, effort: spec.effort };
    if (spec.fast) model.speed = "fast";
    const resources: any[] = spec.repositories
      .map((r) => ({
        type: "github_repository",
        url: r.url,
        authorization_token: r.token,
        ...(r.mountPath ? { mount_path: r.mountPath } : {}),
        ...(r.branch ? { checkout: { type: "branch", name: r.branch } } : {}),
      }))
      .concat(spec.memory.map((m) => ({ type: "memory_store", memory_store_id: m.storeId, access: m.access, instructions: m.instructions })) as any[]);
    const body: any = {
      agent: {
        type: "agent_with_overrides",
        id: agent.id,
        model,
        tools: buildTools(spec.profile, spec),
        mcp_servers: buildMcpServers(spec.profile, spec),
        ...(spec.skills.length ? { skills: spec.skills } : {}),
      },
      environment_id: environmentId,
      title: spec.title.slice(0, 200),
      metadata: spec.metadata,
    };
    if (resources.length) body.resources = resources;
    if (spec.vaultIds.length) body.vault_ids = spec.vaultIds;
    if (spec.budgetCents) body.budget = { type: "limit", max_list_cost: { amount: String(Math.round(spec.budgetCents)), currency: "USD" } };
    const session = await this.call("POST", "/v1/sessions", { json: body });
    this.log.info("session created", session.id, spec.profile);
    return session.id;
  }

  async send(sessionId: string, events: OutboundEvent[]): Promise<void> {
    await this.call("POST", `/v1/sessions/${sessionId}/events`, { json: { events } });
  }

  async listEvents(sessionId: string, since: string | null): Promise<RuntimeEvent[]> {
    const out: RuntimeEvent[] = [];
    let page: string | undefined;
    for (let i = 0; i < 20; i++) {
      const query: Record<string, string | number | undefined> = { limit: 100, order: "asc", page };
      if (since && sinceFilterWorks) query["created_at[gte]"] = since;
      let res: any;
      try {
        res = await this.call("GET", `/v1/sessions/${sessionId}/events`, { query });
      } catch (err) {
        if (err instanceof RuntimeError && err.status === 400 && since && sinceFilterWorks && !page) {
          // Fall back to full listing; the pump skips events it already handled.
          this.log.warn("events list rejected the time filter; listing all events", err.message);
          sinceFilterWorks = false;
          i--;
          continue;
        }
        throw err;
      }
      const data: RuntimeEvent[] = Array.isArray(res.data) ? res.data : [];
      for (const ev of data) out.push(ev);
      page = res.next_page || undefined;
      if (!page) break;
    }
    return out;
  }

  async archive(sessionId: string): Promise<void> {
    await this.call("POST", `/v1/sessions/${sessionId}/archive`, { json: {} });
  }

  async costCents(sessionId: string): Promise<number | null> {
    const s = await this.call("GET", `/v1/sessions/${sessionId}`);
    const usage = s && s.usage;
    const amount = usage && usage.list_cost && usage.list_cost.amount;
    return amount == null ? null : Number(amount);
  }

  // ------------------------------------------------------------------ files

  async uploadFile(data: Buffer, filename: string, mime: string): Promise<string> {
    const { body, contentType } = multipart({ name: "file", filename, mime, data });
    const file = await this.call("POST", "/v1/files", { body, contentType, beta: null, timeoutMs: 60000 });
    return file.id;
  }

  async attachFile(sessionId: string, fileId: string, mountPath: string): Promise<void> {
    await this.call("POST", `/v1/sessions/${sessionId}/resources`, { json: { type: "file", file_id: fileId, mount_path: mountPath } });
  }

  async outputFiles(sessionId: string): Promise<OutputFile[]> {
    const out: OutputFile[] = [];
    let after: string | undefined;
    for (let i = 0; i < 10; i++) {
      const res = await this.call("GET", "/v1/files", { query: { scope_id: sessionId, limit: 100, after_id: after } });
      const data: any[] = Array.isArray(res.data) ? res.data : [];
      for (const f of data) out.push({ id: f.id, filename: f.filename, size: Number(f.size_bytes) || 0, mime: f.mime_type });
      if (!res.has_more || !data.length) break;
      after = res.last_id || data[data.length - 1].id;
    }
    return out;
  }

  async download(fileId: string): Promise<Buffer> {
    return this.call("GET", `/v1/files/${fileId}/content`, { beta: null, binary: true, timeoutMs: 60000 });
  }

  // ------------------------------------------------------------------ memory

  async createMemoryStore(name: string, description: string): Promise<string> {
    const store = await this.call("POST", "/v1/memory_stores", { json: { name, description }, beta: BETA_MEMORY });
    return store.id;
  }

  async listMemories(storeId: string): Promise<{ path: string; content?: string; size?: number }[]> {
    const out: { path: string; content?: string; size?: number }[] = [];
    let page: string | undefined;
    for (let i = 0; i < 10; i++) {
      const res = await this.call("GET", `/v1/memory_stores/${storeId}/memories`, {
        query: { path_prefix: "/", view: "full", limit: 100, page },
        beta: BETA_MEMORY,
      });
      for (const m of Array.isArray(res.data) ? res.data : []) {
        if (m.type === "memory") out.push({ path: m.path, content: m.content, size: m.content_size_bytes });
      }
      page = res.next_page || undefined;
      if (!page) break;
    }
    return out;
  }

  traceUrl(sessionId: string): string {
    return `https://platform.claude.com/workspaces/${this.opts.consoleWorkspace}/sessions/${sessionId}`;
  }
}
