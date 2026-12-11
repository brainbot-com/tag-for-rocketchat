/**
 * App settings shown under Administration > Apps > Claude > Settings. Labels live in
 * i18n/en.json. Values are read through loadConfig() in config.ts.
 */

export const S = {
  apiKey: "anthropic_api_key",
  runtime: "runtime",
  model: "default_model",
  effort: "effort",
  routerEffort: "router_effort",
  allowFast: "allow_fast_mode",
  participation: "participation",
  channelSessions: "channel_sessions",
  instructions: "instructions",
  webSearch: "web_search",
  webFetch: "web_fetch",
  webDomains: "web_allowed_domains",
  crossPosting: "cross_channel_posting",
  memberEdits: "member_edits",
  botUsername: "bot_username",
  displayName: "display_name",
  useAliases: "use_aliases",
  intro: "intro",
  allowedRoles: "allowed_roles",
  allowedUsers: "allowed_users",
  blockedUsers: "blocked_users",
  allowGuests: "allow_guests",
  approvals: "approvals",
  monthlyLimit: "monthly_limit_usd",
  sessionBudget: "session_budget_usd",
  envId: "environment_id",
  envNetworking: "environment_networking",
  envHosts: "environment_allowed_hosts",
  consoleWorkspace: "console_workspace",
  channelIdle: "channel_session_idle_minutes",
  channelMaxAge: "channel_session_max_age_hours",
  approvalTimeout: "approval_timeout_minutes",
  ambientDebounce: "ambient_debounce_seconds",
  ambientStopMessages: "ambient_stop_after_messages",
  ambientStopDays: "ambient_stop_after_days",
  routineMinInterval: "routine_min_interval_minutes",
  followExpiry: "follow_expiry_days",
  advanced: "advanced_config",
} as const;

export type SettingId = (typeof S)[keyof typeof S];

/** Plain ISetting objects (SettingType values spelled out so this file has no runtime import). */
export interface SettingDef {
  id: SettingId;
  type: "string" | "boolean" | "int" | "select" | "code" | "password";
  packageValue: string | number | boolean;
  required: boolean;
  public: boolean;
  multiline?: boolean;
  section: string;
  i18nLabel: string;
  i18nDescription?: string;
  values?: { key: string; i18nLabel: string }[];
}

const EFFORTS = ["low", "medium", "high", "xhigh", "max"].map((k) => ({ key: k, i18nLabel: `effort_${k}` }));

function def(
  id: SettingId,
  type: SettingDef["type"],
  packageValue: SettingDef["packageValue"],
  section: string,
  extra: Partial<SettingDef> = {},
): SettingDef {
  return { id, type, packageValue, required: false, public: false, section, i18nLabel: `${id}_label`, i18nDescription: `${id}_description`, ...extra };
}

export const SETTINGS: SettingDef[] = [
  def(S.apiKey, "password", "", "anthropic", { required: true }),
  def(S.model, "string", "claude-opus-5-5", "anthropic"),
  def(S.effort, "select", "high", "anthropic", { values: EFFORTS }),
  def(S.routerEffort, "select", "low", "anthropic", { values: EFFORTS }),
  def(S.allowFast, "boolean", true, "anthropic"),
  def(S.sessionBudget, "int", 0, "anthropic"),
  def(S.monthlyLimit, "int", 0, "anthropic"),
  def(S.envId, "string", "", "anthropic"),
  def(S.envNetworking, "select", "limited", "anthropic", {
    values: [
      { key: "limited", i18nLabel: "networking_limited" },
      { key: "unrestricted", i18nLabel: "networking_unrestricted" },
    ],
  }),
  def(S.envHosts, "string", "", "anthropic"),
  def(S.consoleWorkspace, "string", "default", "anthropic"),

  def(S.participation, "select", "auto", "behavior", {
    values: ["mention_only", "auto", "always_awake", "thread_per_message"].map((k) => ({ key: k, i18nLabel: `participation_${k}` })),
  }),
  def(S.channelSessions, "boolean", true, "behavior"),
  def(S.instructions, "string", "", "behavior", { multiline: true }),
  def(S.webSearch, "boolean", false, "behavior"),
  def(S.webFetch, "boolean", false, "behavior"),
  def(S.webDomains, "string", "", "behavior"),
  def(S.crossPosting, "boolean", true, "behavior"),
  def(S.memberEdits, "select", "allow", "behavior", {
    values: [
      { key: "allow", i18nLabel: "member_edits_allow" },
      { key: "block", i18nLabel: "member_edits_block" },
    ],
  }),
  def(S.intro, "select", "detailed", "behavior", {
    values: ["detailed", "short", "off"].map((k) => ({ key: k, i18nLabel: `intro_${k}` })),
  }),

  def(S.botUsername, "string", "", "identity"),
  def(S.displayName, "string", "Claude", "identity"),
  def(S.useAliases, "boolean", true, "identity"),

  def(S.allowedRoles, "string", "", "access"),
  def(S.allowedUsers, "string", "", "access"),
  def(S.blockedUsers, "string", "", "access"),
  def(S.allowGuests, "boolean", false, "access"),
  def(S.approvals, "select", "anyone", "access", {
    values: [
      { key: "anyone", i18nLabel: "approvals_anyone" },
      { key: "requester", i18nLabel: "approvals_requester" },
    ],
  }),

  def(S.channelIdle, "int", 60, "tuning"),
  def(S.channelMaxAge, "int", 24, "tuning"),
  def(S.approvalTimeout, "int", 60, "tuning"),
  def(S.ambientDebounce, "int", 15, "tuning"),
  def(S.ambientStopMessages, "int", 100, "tuning"),
  def(S.ambientStopDays, "int", 10, "tuning"),
  def(S.routineMinInterval, "int", 60, "tuning"),
  def(S.followExpiry, "int", 7, "tuning"),

  def(S.advanced, "code", "", "advanced", { multiline: true }),
  def(S.runtime, "select", "managed-agents", "advanced", {
    values: [
      { key: "managed-agents", i18nLabel: "runtime_managed_agents" },
      { key: "fake", i18nLabel: "runtime_fake" },
    ],
  }),
];
