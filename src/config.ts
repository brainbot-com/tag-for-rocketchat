import { readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

/**
 * Configuration for the bridge.
 *
 * Access is layered the way Claude Tag layers it in Slack: `defaults` apply to the
 * whole Rocket.Chat server, `bundles` are reusable sets of settings, and `channels`
 * override per room. A thread locks its effective settings when its session starts.
 */

export const PARTICIPATION_MODES = ["mention_only", "auto", "always_awake", "thread_per_message"] as const;
export type Participation = (typeof PARTICIPATION_MODES)[number];

export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];

const McpServerSchema = z.object({
  name: z.string().regex(/^[a-zA-Z0-9_-]+$/, "MCP server names may only use letters, digits, _ and -"),
  url: z.string().url(),
  /** always_ask posts an approval request in the thread before each call. */
  permission: z.enum(["always_ask", "auto", "always_allow"]).default("always_ask"),
});
export type McpServerConfig = z.infer<typeof McpServerSchema>;

const RepositorySchema = z.object({
  url: z.string().url(),
  /** Name of the environment variable holding a GitHub token for this repository. */
  tokenEnv: z.string(),
  branch: z.string().optional(),
  mountPath: z.string().optional(),
});
export type RepositoryConfig = z.infer<typeof RepositorySchema>;

const SkillSchema = z.union([
  z.object({ type: z.literal("anthropic"), skill_id: z.string() }),
  z.object({ type: z.literal("custom"), skill_id: z.string(), version: z.string().optional() }),
]);
export type SkillConfig = z.infer<typeof SkillSchema>;

const ScopeSchema = z
  .object({
    /** Turn Claude off for this scope entirely. */
    enabled: z.boolean().optional(),
    bundles: z.array(z.string()).optional(),
    model: z.string().optional(),
    /** Effort for working sessions (threads, DMs). */
    effort: z.enum(EFFORT_LEVELS).optional(),
    /** Effort for the channel session that triages top-level messages. */
    routerEffort: z.enum(EFFORT_LEVELS).optional(),
    allowFastMode: z.boolean().optional(),
    participation: z.enum(PARTICIPATION_MODES).optional(),
    /** Standing instructions, like a channel's custom instructions in Claude Tag. */
    instructions: z.string().optional(),
    mcpServers: z.array(McpServerSchema).optional(),
    vaultIds: z.array(z.string()).optional(),
    repositories: z.array(RepositorySchema).optional(),
    skills: z.array(SkillSchema).optional(),
    environmentId: z.string().optional(),
    webSearch: z.boolean().optional(),
    webFetch: z.boolean().optional(),
    webAllowedDomains: z.array(z.string()).optional(),
    /** Hard cap per Managed Agents session, in USD (list price). */
    sessionBudgetUsd: z.number().positive().optional(),
    /** Cap for everything Claude does in this scope per calendar month, in USD. */
    monthlySpendLimitUsd: z.number().positive().optional(),
    /** "block" stops channel members from changing participation from chat. */
    memberEdits: z.enum(["allow", "block"]).optional(),
    /** Let Claude post into other public channels from here. */
    allowCrossChannelPosting: z.boolean().optional(),
  })
  .strict();
export type ScopeConfig = z.infer<typeof ScopeSchema>;

export const ConfigSchema = z
  .object({
    rocketchat: z.object({
      url: z.string().url(),
      /** The address people use (ROOT_URL), for links. Defaults to url. */
      publicUrl: z.string().url().optional(),
      username: z.string(),
      password: z.string().optional(),
      userId: z.string().optional(),
      authToken: z.string().optional(),
      /** Use per-task display names ("Claude [fixing the deploy]"). Needs message-impersonate. */
      useAliases: z.boolean().default(false),
      displayName: z.string().default("Claude"),
    }),
    anthropic: z
      .object({
        /** Where agent and environment IDs are persisted after setup. */
        stateFile: z.string().default("state/anthropic.json"),
        /** Console workspace for session trace links ("default" or a workspace ID). */
        consoleWorkspace: z.string().default("default"),
        defaultModel: z.string().default("claude-opus-5-5"),
        /** Network policy of the default sandbox environment created by setup. */
        environment: z
          .object({
            name: z.string().default("tag-for-rocketchat"),
            networking: z.enum(["limited", "unrestricted"]).default("limited"),
            allowedHosts: z.array(z.string()).default([]),
            allowPackageManagers: z.boolean().default(true),
            allowMcpServers: z.boolean().default(true),
          })
          .default({ name: "tag-for-rocketchat", networking: "limited", allowedHosts: [], allowPackageManagers: true, allowMcpServers: true }),
      })
      .default({
        stateFile: "state/anthropic.json",
        consoleWorkspace: "default",
        defaultModel: "claude-opus-5-5",
        environment: { name: "tag-for-rocketchat", networking: "limited", allowedHosts: [], allowPackageManagers: true, allowMcpServers: true },
      }),
    runtime: z.enum(["managed-agents", "fake"]).default("managed-agents"),
    storage: z.object({ path: z.string().default("data/tag.db") }).default({ path: "data/tag.db" }),
    defaults: ScopeSchema.default({}),
    bundles: z.record(z.string(), ScopeSchema).default({}),
    channels: z.record(z.string(), ScopeSchema).default({}),
    directMessages: ScopeSchema.default({}),
    groupDirectMessages: ScopeSchema.default({}),
    access: z
      .object({
        /** Rocket.Chat roles allowed to use Claude. Empty means everyone except guests. */
        allowedRoles: z.array(z.string()).default([]),
        allowedUsers: z.array(z.string()).default([]),
        blockedUsers: z.array(z.string()).default([]),
        allowGuests: z.boolean().default(false),
        /** Who may approve a paused tool call: anyone allowed to use Claude, or only the requester. */
        approvals: z.enum(["anyone", "requester"]).default("anyone"),
      })
      .default({ allowedRoles: [], allowedUsers: [], blockedUsers: [], allowGuests: false, approvals: "anyone" }),
    spend: z
      .object({ monthlyLimitUsd: z.number().positive().optional() })
      .default({}),
    sessions: z
      .object({
        channelSessions: z.boolean().default(true),
        channelSessionIdleMinutes: z.number().default(60),
        channelSessionMaxAgeHours: z.number().default(24),
        archiveOnRestart: z.boolean().default(true),
        threadContextMessages: z.number().default(30),
        approvalTimeoutMinutes: z.number().default(60),
        /** Close the event stream this long after a turn ends; it reopens on the next message. */
        streamIdleCloseSeconds: z.number().default(120),
      })
      .default({
        channelSessions: true,
        channelSessionIdleMinutes: 60,
        channelSessionMaxAgeHours: 24,
        archiveOnRestart: true,
        threadContextMessages: 30,
        approvalTimeoutMinutes: 60,
        streamIdleCloseSeconds: 120,
      }),
    ambient: z
      .object({
        debounceSeconds: z.number().default(15),
        stopAfterMessages: z.number().default(100),
        stopAfterDays: z.number().default(10),
      })
      .default({ debounceSeconds: 15, stopAfterMessages: 100, stopAfterDays: 10 }),
    routines: z
      .object({
        minIntervalMinutes: z.number().default(60),
        followExpiryDays: z.number().default(7),
        tickSeconds: z.number().default(30),
      })
      .default({ minIntervalMinutes: 60, followExpiryDays: 7, tickSeconds: 30 }),
    intro: z.enum(["detailed", "short", "off"]).default("detailed"),
    http: z
      .object({
        port: z.number().default(8080),
        /** Base URL used in webhook trigger links. */
        publicUrl: z.string().optional(),
        adminToken: z.string().optional(),
      })
      .default({ port: 8080 }),
  })
  .strict();

export type Config = z.infer<typeof ConfigSchema>;

/** Replace ${VAR} and ${VAR:-default} with environment values. */
export function interpolateEnv(value: unknown, env: NodeJS.ProcessEnv = process.env): unknown {
  if (typeof value === "string") {
    return value.replace(/\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/gi, (_m, name: string, def?: string) => env[name] ?? def ?? "");
  }
  if (Array.isArray(value)) return value.map((v) => interpolateEnv(v, env));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, interpolateEnv(v, env)]));
  }
  return value;
}

export function parseConfig(raw: unknown, env: NodeJS.ProcessEnv = process.env): Config {
  const interpolated = interpolateEnv(raw ?? {}, env) as Record<string, any>;
  // Empty strings from unset env vars mean "not set".
  const rc = interpolated.rocketchat ?? {};
  for (const k of ["password", "userId", "authToken"]) if (rc[k] === "") delete rc[k];
  if (interpolated.http?.adminToken === "") delete interpolated.http.adminToken;
  const config = ConfigSchema.parse(interpolated);
  for (const scope of [config.defaults, config.directMessages, config.groupDirectMessages, ...Object.values(config.channels)]) {
    for (const b of scope.bundles ?? []) {
      if (!config.bundles[b]) throw new Error(`Unknown bundle "${b}"`);
    }
  }
  if (!config.rocketchat.password && !(config.rocketchat.userId && config.rocketchat.authToken)) {
    throw new Error("rocketchat: set either password, or userId + authToken (personal access token)");
  }
  return config;
}

export function loadConfig(path: string): Config {
  if (!existsSync(path)) throw new Error(`Config file not found: ${path} (copy config.example.yaml)`);
  return parseConfig(parseYaml(readFileSync(path, "utf8")));
}

/** Room facts the scope resolver needs. */
export interface RoomScopeKey {
  id: string;
  name?: string;
  type: "c" | "p" | "d" | "l";
  isGroupDm?: boolean;
}

export interface EffectiveSettings {
  enabled: boolean;
  model: string;
  effort: Effort;
  routerEffort: Effort;
  allowFastMode: boolean;
  participation: Participation;
  instructions: string[];
  mcpServers: McpServerConfig[];
  vaultIds: string[];
  repositories: RepositoryConfig[];
  skills: SkillConfig[];
  environmentId?: string;
  webSearch: boolean;
  webFetch: boolean;
  webAllowedDomains: string[];
  sessionBudgetUsd?: number;
  monthlySpendLimitUsd?: number;
  memberEdits: "allow" | "block";
  allowCrossChannelPosting: boolean;
  /** Stable hash: a channel session is replaced when this changes. */
  hash: string;
}

function mergeScope(target: EffectiveSettings, scope: ScopeConfig | undefined): void {
  if (!scope) return;
  if (scope.enabled !== undefined) target.enabled = scope.enabled;
  if (scope.model) target.model = scope.model;
  if (scope.effort) target.effort = scope.effort;
  if (scope.routerEffort) target.routerEffort = scope.routerEffort;
  if (scope.allowFastMode !== undefined) target.allowFastMode = scope.allowFastMode;
  if (scope.participation) target.participation = scope.participation;
  if (scope.instructions?.trim()) target.instructions.push(scope.instructions.trim());
  for (const s of scope.mcpServers ?? []) {
    target.mcpServers = target.mcpServers.filter((x) => x.name !== s.name).concat(s);
  }
  for (const v of scope.vaultIds ?? []) if (!target.vaultIds.includes(v)) target.vaultIds.push(v);
  for (const r of scope.repositories ?? []) {
    target.repositories = target.repositories.filter((x) => x.url !== r.url).concat(r);
  }
  for (const s of scope.skills ?? []) {
    target.skills = target.skills.filter((x) => x.skill_id !== s.skill_id).concat(s);
  }
  if (scope.environmentId) target.environmentId = scope.environmentId;
  if (scope.webSearch !== undefined) target.webSearch = scope.webSearch;
  if (scope.webFetch !== undefined) target.webFetch = scope.webFetch;
  if (scope.webAllowedDomains) target.webAllowedDomains = [...scope.webAllowedDomains];
  if (scope.sessionBudgetUsd !== undefined) target.sessionBudgetUsd = scope.sessionBudgetUsd;
  if (scope.monthlySpendLimitUsd !== undefined) target.monthlySpendLimitUsd = scope.monthlySpendLimitUsd;
  if (scope.memberEdits) target.memberEdits = scope.memberEdits;
  if (scope.allowCrossChannelPosting !== undefined) target.allowCrossChannelPosting = scope.allowCrossChannelPosting;
}

function applyWithBundles(config: Config, target: EffectiveSettings, scope: ScopeConfig | undefined): void {
  if (!scope) return;
  for (const b of scope.bundles ?? []) mergeScope(target, config.bundles[b]);
  mergeScope(target, scope);
}

/** Find the per-channel block: keys may be "#name", "name" or the room ID. */
export function findChannelScope(config: Config, room: RoomScopeKey): ScopeConfig | undefined {
  const c = config.channels;
  return c[room.id] ?? (room.name ? c[`#${room.name}`] ?? c[room.name] : undefined);
}

export function resolveSettings(config: Config, room: RoomScopeKey): EffectiveSettings {
  const s: EffectiveSettings = {
    enabled: true,
    model: config.anthropic.defaultModel,
    effort: "high",
    routerEffort: "low",
    allowFastMode: true,
    participation: "auto",
    instructions: [],
    mcpServers: [],
    vaultIds: [],
    repositories: [],
    skills: [],
    webSearch: false,
    webFetch: false,
    webAllowedDomains: [],
    memberEdits: "allow",
    allowCrossChannelPosting: true,
    hash: "",
  };
  applyWithBundles(config, s, config.defaults);
  if (room.type === "d" && room.isGroupDm) applyWithBundles(config, s, config.groupDirectMessages);
  else if (room.type === "d") applyWithBundles(config, s, config.directMessages);
  else applyWithBundles(config, s, findChannelScope(config, room));
  const { hash: _ignored, ...rest } = s;
  s.hash = createHash("sha256").update(JSON.stringify(rest)).digest("hex").slice(0, 16);
  return s;
}
