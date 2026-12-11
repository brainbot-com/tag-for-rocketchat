import { beforeEach, describe, expect, it } from "vitest";
import { ManagedAgentsRuntime, resetEnsureCache } from "../app/src/runtime/managed-agents";
import type { SessionSpec } from "../app/src/runtime/types";
import type { HttpClient, HttpRequest, HttpResponse } from "../app/src/ports";
import { MemoryKV, MemoryLog } from "./helpers/fakes";

type Handler = (req: HttpRequest, url: URL) => Partial<HttpResponse> & { json?: unknown };

/** Answers Anthropic API calls from a route table and records them. */
function fakeApi(routes: Record<string, Handler>) {
  const calls: { method: string; path: string; req: HttpRequest }[] = [];
  const http: HttpClient = {
    async request(method, url, req = {}) {
      const u = new URL(url);
      calls.push({ method, path: u.pathname, req });
      const key = Object.keys(routes).find((k) => {
        const [m, p] = k.split(" ");
        return m === method && new RegExp(`^${p}$`).test(u.pathname);
      });
      if (!key) return { status: 404, headers: {}, text: JSON.stringify({ error: { type: "not_found_error", message: `no route ${method} ${u.pathname}` } }) };
      const out = routes[key](req, u);
      return { status: out.status || 200, headers: out.headers || {}, text: out.json !== undefined ? JSON.stringify(out.json) : out.text || "", data: out.data };
    },
  };
  return { http, calls };
}

const spec = (over: Partial<SessionSpec> = {}): SessionSpec => ({
  profile: "worker",
  title: "task · #general",
  model: "claude-opus-5-5",
  effort: "high",
  fast: false,
  mcpServers: [],
  skills: [],
  webSearch: false,
  webFetch: false,
  webAllowedDomains: [],
  vaultIds: [],
  repositories: [],
  memory: [],
  metadata: { source: "rocketchat" },
  ...over,
});

const opts = { apiKey: "sk-ant-test-key", defaultModel: "claude-opus-5-5", consoleWorkspace: "default", environment: { networking: "limited" as const, allowedHosts: ["example.com"] } };

describe("Managed Agents runtime", () => {
  beforeEach(() => resetEnsureCache());

  it("creates the environment and agents once, then sessions with overrides", async () => {
    let agents = 0;
    const api = fakeApi({
      "POST /v1/environments": () => ({ json: { id: "env_1" } }),
      "POST /v1/agents": () => ({ json: { id: `agent_${++agents}`, version: 1 } }),
      "POST /v1/sessions": () => ({ json: { id: "sesn_1" } }),
    });
    const kv = new MemoryKV();
    const rt = new ManagedAgentsRuntime(api.http, kv, opts, new MemoryLog());
    const id = await rt.createSession(
      spec({
        fast: true,
        budgetCents: 2500,
        memory: [{ storeId: "memstore_1", access: "read_only", instructions: "notes" }],
        repositories: [{ url: "https://github.com/acme/app", token: "ghp_x", branch: "main" }],
      }),
    );
    expect(id).toBe("sesn_1");
    await rt.createSession(spec({ profile: "router" }));
    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /v1/environments",
      "POST /v1/agents",
      "POST /v1/agents",
      "POST /v1/sessions",
      "POST /v1/sessions",
    ]);
    const env = api.calls[0].req.json as any;
    expect(env.config.networking).toEqual({ type: "limited", allow_package_managers: true, allow_mcp_servers: true, allowed_hosts: ["example.com"] });
    const headers = api.calls[3].req.headers!;
    expect(headers["x-api-key"]).toBe("sk-ant-test-key");
    expect(headers["anthropic-version"]).toBe("2026-10-21");
    expect(headers["anthropic-beta"]).toBe("managed-agents-2026-04-01");
    const body = api.calls[3].req.json as any;
    expect(body.environment_id).toBe("env_1");
    expect(body.agent).toMatchObject({ type: "agent_with_overrides", id: "agent_2", model: { id: "claude-opus-5-5", effort: "high", speed: "fast" } });
    expect(body.budget).toEqual({ type: "limit", max_list_cost: { amount: "2500", currency: "USD" } });
    expect(body.resources).toEqual([
      { type: "github_repository", url: "https://github.com/acme/app", authorization_token: "ghp_x", checkout: { type: "branch", name: "main" } },
      { type: "memory_store", memory_store_id: "memstore_1", access: "read_only", instructions: "notes" },
    ]);
    expect((api.calls[4].req.json as any).agent.id).toBe("agent_1");
    expect(await kv.get("anthropic:resources")).toMatchObject({ environmentId: "env_1", agents: { router: { id: "agent_1" }, worker: { id: "agent_2" } } });
  });

  it("updates an agent when its definition changed", async () => {
    const api = fakeApi({
      "POST /v1/agents/agent_r": () => ({ json: { id: "agent_r", version: 2 } }),
      "POST /v1/agents/agent_w": () => ({ json: { id: "agent_w", version: 2 } }),
      "POST /v1/sessions": () => ({ json: { id: "sesn_1" } }),
    });
    const kv = new MemoryKV();
    await kv.put("anthropic:resources", {
      environmentId: "env_1",
      agents: { router: { id: "agent_r", version: 1, hash: "old" }, worker: { id: "agent_w", version: 1, hash: "old" } },
    });
    await new ManagedAgentsRuntime(api.http, kv, opts, new MemoryLog()).createSession(spec());
    expect(api.calls.map((c) => c.path)).toEqual(["/v1/agents/agent_r", "/v1/agents/agent_w", "/v1/sessions"]);
  });

  it("pages through events and falls back when the time filter is rejected", async () => {
    let rejected = false;
    const api = fakeApi({
      "GET /v1/sessions/s1/events": (req) => {
        if (req.query!["created_at[gte]"] && !rejected) {
          rejected = true;
          return { status: 400, json: { error: { type: "invalid_request_error", message: "unknown filter" } } };
        }
        return req.query!.page === "p2" ? { json: { data: [{ id: "e2" }] } } : { json: { data: [{ id: "e1" }], next_page: "p2" } };
      },
    });
    const rt = new ManagedAgentsRuntime(api.http, new MemoryKV(), opts, new MemoryLog());
    const events = await rt.listEvents("s1", "2026-01-01T00:00:00Z");
    expect(events.map((e) => e.id)).toEqual(["e1", "e2"]);
    expect(api.calls[0].req.query).toMatchObject({ limit: 100, order: "asc", "created_at[gte]": "2026-01-01T00:00:00Z" });
    expect(api.calls[1].req.query!["created_at[gte]"]).toBeUndefined();
  });

  it("raises API errors with status and type, and reads costs and outputs", async () => {
    const api = fakeApi({
      "GET /v1/sessions/gone": () => ({ status: 404, json: { error: { type: "not_found_error", message: "no such session" } } }),
      "GET /v1/sessions/s1": () => ({ json: { id: "s1", usage: { list_cost: { amount: "137", currency: "USD" } } } }),
      "GET /v1/files": () => ({ json: { data: [{ id: "file_1", filename: "report.md", size_bytes: 12, mime_type: "text/markdown" }], has_more: false } }),
      "GET /v1/files/file_1/content": () => ({ data: Buffer.from("# report") }),
      "POST /v1/memory_stores": () => ({ json: { id: "memstore_9" } }),
    });
    const rt = new ManagedAgentsRuntime(api.http, new MemoryKV(), opts, new MemoryLog());
    await expect(rt.costCents("gone")).rejects.toMatchObject({ status: 404, type: "not_found_error" });
    expect(await rt.costCents("s1")).toBe(137);
    expect(await rt.outputFiles("s1")).toEqual([{ id: "file_1", filename: "report.md", size: 12, mime: "text/markdown" }]);
    expect(api.calls.at(-1)!.req.query).toMatchObject({ scope_id: "s1" });
    expect((await rt.download("file_1")).toString()).toBe("# report");
    expect(api.calls.at(-1)!.req.headers!["anthropic-beta"]).toBeUndefined();
    expect(await rt.createMemoryStore("channel-general", "notes")).toBe("memstore_9");
    expect(api.calls.at(-1)!.req.headers!["anthropic-beta"]).toBe("agent-memory-2026-07-22");
  });

  it("refuses to call the API without a key", async () => {
    const api = fakeApi({});
    const rt = new ManagedAgentsRuntime(api.http, new MemoryKV(), { ...opts, apiKey: "" }, new MemoryLog());
    await expect(rt.createSession(spec())).rejects.toThrow(/API key is not set/);
    expect(api.calls).toHaveLength(0);
  });
});
