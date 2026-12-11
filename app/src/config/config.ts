import { createHash } from "crypto";
import { S, SETTINGS, type SettingId } from "./settings";
import { splitList } from "../core/format";

/**
 * Configuration is layered the way Claude Tag layers it in Slack: server-wide defaults
 * (the app settings), reusable bundles, and per-channel overrides. Bundles and channel
 * overrides live in the "Advanced configuration (JSON)" setting.
 */

export const PARTICIPATION_MODES = ["mention_only", "auto", "always_awake", "thread_per_message"] as const;
export type Participation = (typeof PARTICIPATION_MODES)[number];

export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];

export interface McpServerConfig {
  name: string;
  url: string;
  /** always_ask posts an approval request in the thread before each call. */
  permission: "always_ask" | "auto" | "always_allow";
}

export interface RepositoryConfig {
  url: string;
  /** GitHub token with access to this repository. Only admins can read app settings. */
  token: string;
  branch?: string;
  mountPath?: string;
}

export type SkillConfig = { type: "anthropic"; skill_id: string } | { type: "custom"; skill_id: string; version?: string };

export interface ScopeConfig {
  enabled?: boolean;
  bundles?: string[];
  model?: string;
  effort?: Effort;
  routerEffort?: Effort;
  allowFastMode?: boolean;
  participation?: Participation;
  instructions?: string;
  mcpServers?: McpServerConfig[];
  vaultIds?: string[];
  repositories?: RepositoryConfig[];
  skills?: SkillConfig[];
  environmentId?: string;
  webSearch?: boolean;
  webFetch?: boolean;
  webAllowedDomains?: string[];
  sessionBudgetUsd?: number;
  monthlySpendLimitUsd?: number;
  memberEdits?: "allow" | "block";
  allowCrossChannelPosting?: boolean;
}

export interface AdvancedConfig {
  defaults: ScopeConfig;
  bundles: Record<string, ScopeConfig>;
  channels: Record<string, ScopeConfig>;
  directMessages: ScopeConfig;
  groupDirectMessages: ScopeConfig;
}

export interface AppConfig {
  apiKey: string;
  runtime: "managed-agents" | "fake";
  defaultModel: string;
  botUsername: string;
  displayName: string;
  useAliases: boolean;
  consoleWorkspace: string;
  environment: { id?: string; networking: "limited" | "unrestricted"; allowedHosts: string[] };
  intro: "detailed" | "short" | "off";
  /** Server-wide scope built from the app settings. */
  base: ScopeConfig;
  advanced: AdvancedConfig;
  /** Problems found in the advanced JSON; the JSON is ignored when set. */
  advancedErrors: string[];
  access: {
    allowedRoles: string[];
    allowedUsers: string[];
    blockedUsers: string[];
    allowGuests: boolean;
    approvals: "anyone" | "requester";
  };
  spend: { monthlyLimitUsd?: number };
  sessions: {
    channelSessions: boolean;
    channelSessionIdleMinutes: number;
    channelSessionMaxAgeHours: number;
    archiveOnRestart: boolean;
    threadContextMessages: number;
    approvalTimeoutMinutes: number;
  };
  ambient: { debounceSeconds: number; stopAfterMessages: number; stopAfterDays: number };
  routines: { minIntervalMinutes: number; followExpiryDays: number };
}

export type SettingReader = (id: SettingId) => unknown;

function asString(v: unknown, def = ""): string {
  return typeof v === "string" ? v : v == null ? def : String(v);
}

function asBool(v: unknown, def: boolean): boolean {
  return typeof v === "boolean" ? v : v === "true" ? true : v === "false" ? false : def;
}

function asNumber(v: unknown, def: number, min = 0): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) && n >= min ? n : def;
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[], def: T): T {
  return allowed.indexOf(v as T) >= 0 ? (v as T) : def;
}

function packageDefault(id: SettingId): unknown {
  for (const s of SETTINGS) if (s.id === id) return s.packageValue;
  return undefined;
}

// ------------------------------------------------------------------ advanced JSON validation

function checkScope(raw: unknown, path: string, errors: string[]): ScopeConfig {
  if (raw == null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    errors.push(`${path} must be an object`);
    return {};
  }
  const r = raw as Record<string, unknown>;
  const out: ScopeConfig = {};
  const known = [
    "enabled",
    "bundles",
    "model",
    "effort",
    "routerEffort",
    "allowFastMode",
    "participation",
    "instructions",
    "mcpServers",
    "vaultIds",
    "repositories",
    "skills",
    "environmentId",
    "webSearch",
    "webFetch",
    "webAllowedDomains",
    "sessionBudgetUsd",
    "monthlySpendLimitUsd",
    "memberEdits",
    "allowCrossChannelPosting",
  ];
  for (const k of Object.keys(r)) if (known.indexOf(k) < 0) errors.push(`${path}.${k} is not a known setting`);
  const bool = (k: keyof ScopeConfig) => {
    if (r[k] === undefined) return;
    if (typeof r[k] !== "boolean") errors.push(`${path}.${k} must be true or false`);
    else (out as any)[k] = r[k];
  };
  const str = (k: keyof ScopeConfig) => {
    if (r[k] === undefined) return;
    if (typeof r[k] !== "string") errors.push(`${path}.${k} must be a string`);
    else (out as any)[k] = r[k];
  };
  const strList = (k: keyof ScopeConfig) => {
    if (r[k] === undefined) return;
    const v = r[k];
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) errors.push(`${path}.${k} must be a list of strings`);
    else (out as any)[k] = v.slice();
  };
  const positive = (k: keyof ScopeConfig) => {
    if (r[k] === undefined) return;
    if (typeof r[k] !== "number" || !((r[k] as number) > 0)) errors.push(`${path}.${k} must be a positive number`);
    else (out as any)[k] = r[k];
  };
  const choice = (k: keyof ScopeConfig, allowed: readonly string[]) => {
    if (r[k] === undefined) return;
    if (allowed.indexOf(r[k] as string) < 0) errors.push(`${path}.${k} must be one of ${allowed.join(", ")}`);
    else (out as any)[k] = r[k];
  };
  bool("enabled");
  strList("bundles");
  str("model");
  choice("effort", EFFORT_LEVELS);
  choice("routerEffort", EFFORT_LEVELS);
  bool("allowFastMode");
  choice("participation", PARTICIPATION_MODES);
  str("instructions");
  strList("vaultIds");
  str("environmentId");
  bool("webSearch");
  bool("webFetch");
  strList("webAllowedDomains");
  positive("sessionBudgetUsd");
  positive("monthlySpendLimitUsd");
  choice("memberEdits", ["allow", "block"]);
  bool("allowCrossChannelPosting");

  if (r.mcpServers !== undefined) {
    if (!Array.isArray(r.mcpServers)) errors.push(`${path}.mcpServers must be a list`);
    else {
      out.mcpServers = [];
      r.mcpServers.forEach((m: any, i: number) => {
        const p = `${path}.mcpServers[${i}]`;
        if (!m || typeof m.name !== "string" || !/^[a-zA-Z0-9_-]+$/.test(m.name)) errors.push(`${p}.name must use only letters, digits, _ and -`);
        else if (typeof m.url !== "string" || !/^https?:\/\//.test(m.url)) errors.push(`${p}.url must be an http(s) URL`);
        else {
          const permission = m.permission === undefined ? "always_ask" : m.permission;
          if (["always_ask", "auto", "always_allow"].indexOf(permission) < 0) errors.push(`${p}.permission must be always_ask, auto or always_allow`);
          else out.mcpServers!.push({ name: m.name, url: m.url, permission });
        }
      });
    }
  }
  if (r.repositories !== undefined) {
    if (!Array.isArray(r.repositories)) errors.push(`${path}.repositories must be a list`);
    else {
      out.repositories = [];
      r.repositories.forEach((x: any, i: number) => {
        const p = `${path}.repositories[${i}]`;
        if (!x || typeof x.url !== "string" || !/^https:\/\//.test(x.url)) errors.push(`${p}.url must be an https URL`);
        else if (typeof x.token !== "string" || !x.token) errors.push(`${p}.token is required`);
        else
          out.repositories!.push({
            url: x.url,
            token: x.token,
            ...(typeof x.branch === "string" ? { branch: x.branch } : {}),
            ...(typeof x.mountPath === "string" ? { mountPath: x.mountPath } : {}),
          });
      });
    }
  }
  if (r.skills !== undefined) {
    if (!Array.isArray(r.skills)) errors.push(`${path}.skills must be a list`);
    else {
      out.skills = [];
      r.skills.forEach((x: any, i: number) => {
        const p = `${path}.skills[${i}]`;
        if (!x || (x.type !== "anthropic" && x.type !== "custom") || typeof x.skill_id !== "string") errors.push(`${p} needs type (anthropic or custom) and skill_id`);
        else out.skills!.push(x.type === "custom" && typeof x.version === "string" ? { type: "custom", skill_id: x.skill_id, version: x.version } : { type: x.type, skill_id: x.skill_id });
      });
    }
  }
  return out;
}

export function parseAdvanced(text: string): { advanced: AdvancedConfig; errors: string[] } {
  const empty: AdvancedConfig = { defaults: {}, bundles: {}, channels: {}, directMessages: {}, groupDirectMessages: {} };
  if (!text.trim()) return { advanced: empty, errors: [] };
  let raw: any;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { advanced: empty, errors: [`Advanced configuration is not valid JSON: ${(err as Error).message}`] };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { advanced: empty, errors: ["Advanced configuration must be a JSON object"] };
  const errors: string[] = [];
  for (const k of Object.keys(raw)) {
    if (["defaults", "bundles", "channels", "directMessages", "groupDirectMessages"].indexOf(k) < 0) errors.push(`${k} is not a known section`);
  }
  const mapOf = (v: unknown, path: string): Record<string, ScopeConfig> => {
    const out: Record<string, ScopeConfig> = {};
    if (v == null) return out;
    if (typeof v !== "object" || Array.isArray(v)) {
      errors.push(`${path} must be an object`);
      return out;
    }
    for (const k of Object.keys(v as object)) out[k] = checkScope((v as any)[k], `${path}.${k}`, errors);
    return out;
  };
  const advanced: AdvancedConfig = {
    defaults: checkScope(raw.defaults, "defaults", errors),
    bundles: mapOf(raw.bundles, "bundles"),
    channels: mapOf(raw.channels, "channels"),
    directMessages: checkScope(raw.directMessages, "directMessages", errors),
    groupDirectMessages: checkScope(raw.groupDirectMessages, "groupDirectMessages", errors),
  };
  const scopes: [string, ScopeConfig][] = [
    ["defaults", advanced.defaults],
    ["directMessages", advanced.directMessages],
    ["groupDirectMessages", advanced.groupDirectMessages],
  ];
  for (const k of Object.keys(advanced.channels)) scopes.push([`channels.${k}`, advanced.channels[k]]);
  for (const [path, scope] of scopes) {
    for (const b of scope.bundles || []) if (!advanced.bundles[b]) errors.push(`${path}.bundles names unknown bundle "${b}"`);
  }
  return errors.length ? { advanced: empty, errors } : { advanced, errors };
}

export function loadConfig(read: SettingReader): AppConfig {
  const get = (id: SettingId) => {
    const v = read(id);
    return v === undefined || v === null ? packageDefault(id) : v;
  };
  const { advanced, errors } = parseAdvanced(asString(get(S.advanced)));
  const domains = splitList(asString(get(S.webDomains)));
  const monthly = asNumber(get(S.monthlyLimit), 0);
  const budget = asNumber(get(S.sessionBudget), 0);
  const base: ScopeConfig = {
    model: asString(get(S.model)).trim() || "claude-opus-5-5",
    effort: oneOf(get(S.effort), EFFORT_LEVELS, "high"),
    routerEffort: oneOf(get(S.routerEffort), EFFORT_LEVELS, "low"),
    allowFastMode: asBool(get(S.allowFast), true),
    participation: oneOf(get(S.participation), PARTICIPATION_MODES, "auto"),
    webSearch: asBool(get(S.webSearch), false),
    webFetch: asBool(get(S.webFetch), false),
    webAllowedDomains: domains,
    memberEdits: oneOf(get(S.memberEdits), ["allow", "block"] as const, "allow"),
    allowCrossChannelPosting: asBool(get(S.crossPosting), true),
    ...(asString(get(S.instructions)).trim() ? { instructions: asString(get(S.instructions)).trim() } : {}),
    ...(budget > 0 ? { sessionBudgetUsd: budget } : {}),
  };
  const envId = asString(get(S.envId)).trim();
  return {
    apiKey: asString(get(S.apiKey)).trim(),
    runtime: oneOf(get(S.runtime), ["managed-agents", "fake"] as const, "managed-agents"),
    defaultModel: base.model!,
    botUsername: asString(get(S.botUsername)).trim().replace(/^@/, ""),
    displayName: asString(get(S.displayName)).trim() || "Claude",
    useAliases: asBool(get(S.useAliases), true),
    consoleWorkspace: asString(get(S.consoleWorkspace)).trim() || "default",
    environment: {
      ...(envId ? { id: envId } : {}),
      networking: oneOf(get(S.envNetworking), ["limited", "unrestricted"] as const, "limited"),
      allowedHosts: splitList(asString(get(S.envHosts))),
    },
    intro: oneOf(get(S.intro), ["detailed", "short", "off"] as const, "detailed"),
    base,
    advanced,
    advancedErrors: errors,
    access: {
      allowedRoles: splitList(asString(get(S.allowedRoles))),
      allowedUsers: splitList(asString(get(S.allowedUsers))).map((u) => u.replace(/^@/, "")),
      blockedUsers: splitList(asString(get(S.blockedUsers))).map((u) => u.replace(/^@/, "")),
      allowGuests: asBool(get(S.allowGuests), false),
      approvals: oneOf(get(S.approvals), ["anyone", "requester"] as const, "anyone"),
    },
    spend: monthly > 0 ? { monthlyLimitUsd: monthly } : {},
    sessions: {
      channelSessions: asBool(get(S.channelSessions), true),
      channelSessionIdleMinutes: asNumber(get(S.channelIdle), 60, 1),
      channelSessionMaxAgeHours: asNumber(get(S.channelMaxAge), 24, 1),
      archiveOnRestart: true,
      threadContextMessages: 30,
      approvalTimeoutMinutes: asNumber(get(S.approvalTimeout), 60, 1),
    },
    ambient: {
      debounceSeconds: asNumber(get(S.ambientDebounce), 15, 1),
      stopAfterMessages: asNumber(get(S.ambientStopMessages), 100, 1),
      stopAfterDays: asNumber(get(S.ambientStopDays), 10, 1),
    },
    routines: {
      minIntervalMinutes: asNumber(get(S.routineMinInterval), 60, 1),
      followExpiryDays: asNumber(get(S.followExpiry), 7, 1),
    },
  };
}

// ------------------------------------------------------------------ effective settings for a room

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
  if (scope.instructions && scope.instructions.trim()) target.instructions.push(scope.instructions.trim());
  for (const s of scope.mcpServers || []) target.mcpServers = target.mcpServers.filter((x) => x.name !== s.name).concat(s);
  for (const v of scope.vaultIds || []) if (target.vaultIds.indexOf(v) < 0) target.vaultIds.push(v);
  for (const r of scope.repositories || []) target.repositories = target.repositories.filter((x) => x.url !== r.url).concat(r);
  for (const s of scope.skills || []) target.skills = target.skills.filter((x) => x.skill_id !== s.skill_id).concat(s);
  if (scope.environmentId) target.environmentId = scope.environmentId;
  if (scope.webSearch !== undefined) target.webSearch = scope.webSearch;
  if (scope.webFetch !== undefined) target.webFetch = scope.webFetch;
  if (scope.webAllowedDomains) target.webAllowedDomains = scope.webAllowedDomains.slice();
  if (scope.sessionBudgetUsd !== undefined) target.sessionBudgetUsd = scope.sessionBudgetUsd;
  if (scope.monthlySpendLimitUsd !== undefined) target.monthlySpendLimitUsd = scope.monthlySpendLimitUsd;
  if (scope.memberEdits) target.memberEdits = scope.memberEdits;
  if (scope.allowCrossChannelPosting !== undefined) target.allowCrossChannelPosting = scope.allowCrossChannelPosting;
}

function applyWithBundles(config: AppConfig, target: EffectiveSettings, scope: ScopeConfig | undefined): void {
  if (!scope) return;
  for (const b of scope.bundles || []) mergeScope(target, config.advanced.bundles[b]);
  mergeScope(target, scope);
}

/** Per-channel block: keys may be "#name", "name" or the room ID. */
export function findChannelScope(config: AppConfig, room: RoomScopeKey): ScopeConfig | undefined {
  const c = config.advanced.channels;
  return c[room.id] || (room.name ? c[`#${room.name}`] || c[room.name] : undefined);
}

export function resolveSettings(config: AppConfig, room: RoomScopeKey): EffectiveSettings {
  const s: EffectiveSettings = {
    enabled: true,
    model: config.defaultModel,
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
  mergeScope(s, config.base);
  if (config.environment.id) s.environmentId = config.environment.id;
  applyWithBundles(config, s, config.advanced.defaults);
  if (room.type === "d" && room.isGroupDm) applyWithBundles(config, s, config.advanced.groupDirectMessages);
  else if (room.type === "d") applyWithBundles(config, s, config.advanced.directMessages);
  else applyWithBundles(config, s, findChannelScope(config, room));
  const copy: Record<string, unknown> = {};
  for (const k of Object.keys(s)) if (k !== "hash") copy[k] = (s as any)[k];
  s.hash = createHash("sha256").update(JSON.stringify(copy)).digest("hex").slice(0, 16);
  return s;
}
