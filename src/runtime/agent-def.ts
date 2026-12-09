import { createHash } from "node:crypto";
import { customTools } from "../core/tool-defs.js";
import { ROUTER_SYSTEM, WORKER_SYSTEM } from "../core/prompts.js";
import type { SessionSpec } from "./types.js";

export type Profile = "router" | "worker";

type ToolsetSpec = Pick<SessionSpec, "mcpServers" | "webSearch" | "webFetch" | "webAllowedDomains">;

/** Built-in agent toolset config: workers get the full sandbox, routers only file tools for memory. */
function agentToolset(profile: Profile, spec: ToolsetSpec) {
  const webConfig = (name: "web_search" | "web_fetch", on: boolean) => {
    const entry: Record<string, unknown> = { name, enabled: on };
    if (on && spec.webAllowedDomains.length) entry.allowed_domains = spec.webAllowedDomains;
    return entry;
  };
  if (profile === "router") {
    return {
      type: "agent_toolset_20260401" as const,
      default_config: { enabled: false, permission_policy: { type: "auto" as const } },
      configs: [
        { name: "read", enabled: true },
        { name: "write", enabled: true },
        { name: "edit", enabled: true },
        { name: "glob", enabled: true },
        { name: "grep", enabled: true },
      ],
    };
  }
  return {
    type: "agent_toolset_20260401" as const,
    default_config: { enabled: true, permission_policy: { type: "auto" as const } },
    configs: [webConfig("web_search", spec.webSearch), webConfig("web_fetch", spec.webFetch)],
  };
}

/** The complete tools array for a session (overrides replace the agent's list in full). */
export function buildTools(profile: Profile, spec: ToolsetSpec): any[] {
  const tools: any[] = [agentToolset(profile, spec), ...customTools(profile)];
  if (profile === "worker") {
    for (const s of spec.mcpServers) {
      tools.push({ type: "mcp_toolset", mcp_server_name: s.name, default_config: { permission_policy: { type: s.permission } } });
    }
  }
  return tools;
}

export function buildMcpServers(profile: Profile, spec: ToolsetSpec): any[] {
  return profile === "worker" ? spec.mcpServers.map((s) => ({ type: "url", name: s.name, url: s.url })) : [];
}

/** Agent object as stored in Managed Agents (created once by setup, updated when this changes). */
export function agentDefinition(profile: Profile, model: string) {
  const base: ToolsetSpec = { mcpServers: [], webSearch: false, webFetch: false, webAllowedDomains: [] };
  return {
    name: profile === "router" ? "Rocket.Chat Claude - channel" : "Rocket.Chat Claude - worker",
    description:
      profile === "router"
        ? "Channel-level presence for tag-for-rocketchat: triages top-level messages and starts working sessions."
        : "Working session for tag-for-rocketchat: does the work in a Rocket.Chat thread or DM.",
    model: { id: model, effort: profile === "router" ? "low" : "high" },
    system: profile === "router" ? ROUTER_SYSTEM : WORKER_SYSTEM,
    tools: buildTools(profile, base),
    metadata: { app: "tag-for-rocketchat", profile },
  };
}

export function definitionHash(def: unknown): string {
  return createHash("sha256").update(JSON.stringify(def)).digest("hex").slice(0, 16);
}
