import type { IHttp, ILogger, IModify, IPersistence, IRead } from "@rocket.chat/apps-engine/definition/accessors";
import type { IUser } from "@rocket.chat/apps-engine/definition/users";
import { loadConfig, type AppConfig } from "../config/config";
import { SETTINGS, type SettingId } from "../config/settings";
import type { Log, Scheduler } from "../ports";
import { buildCore, type Core } from "../core/core";
import { RcKV } from "./kv";
import { RcHttp } from "./http";
import { RcChat } from "./chat";

export const JOB = {
  pump: "pump",
  pumpKick: "pump-kick",
  tick: "tick",
  ambientFlush: "ambient-flush",
  followFlush: "follow-flush",
  routineRun: "routine-run",
} as const;

const CONFIG_TTL = 30000;
let configCache: { config: AppConfig; at: number } | null = null;
let botCache: { user: IUser; key: string; at: number } | null = null;

/** Settings changed: read them again on the next call. */
export function invalidateConfig(): void {
  configCache = null;
  botCache = null;
}

export async function readConfig(read: IRead, log?: Log): Promise<AppConfig> {
  if (configCache && Date.now() - configCache.at < CONFIG_TTL) return configCache.config;
  const reader = read.getEnvironmentReader().getSettings();
  const values: { [id: string]: unknown } = {};
  await Promise.all(
    SETTINGS.map(async (s) => {
      values[s.id] = await reader.getValueById(s.id).catch(() => undefined);
    }),
  );
  const config = loadConfig((id: SettingId) => values[id]);
  if (log && config.advancedErrors.length) log.warn("advanced configuration ignored:", config.advancedErrors.join("; "));
  configCache = { config, at: Date.now() };
  return config;
}

/** The user Claude posts as: the configured bot user if it exists, otherwise the app's own user. */
async function resolveBot(read: IRead, config: AppConfig, log: Log): Promise<IUser> {
  const key = config.botUsername || "";
  if (botCache && botCache.key === key && Date.now() - botCache.at < 5 * 60000) return botCache.user;
  const reader = read.getUserReader();
  let user: IUser | undefined;
  if (key) {
    user = await reader.getByUsername(key).catch(() => undefined);
    if (!user) log.warn(`bot user @${key} not found; posting as the app user`);
  }
  if (!user) user = await reader.getAppUser();
  if (!user) throw new Error("The app user is missing.");
  botCache = { user, key, at: Date.now() };
  return user;
}

export function makeLog(logger: ILogger): Log {
  return {
    debug: (...a: unknown[]) => logger.debug(...a),
    info: (...a: unknown[]) => logger.info(...a),
    warn: (...a: unknown[]) => logger.warn(...a),
    error: (...a: unknown[]) => logger.error(...a),
  };
}

function makeScheduler(modify: IModify | undefined, log: Log): Scheduler {
  const once = async (id: string, delayMs: number, data?: object) => {
    if (!modify) {
      log.warn("cannot schedule from this call", id);
      return;
    }
    await modify.getScheduler().scheduleOnce({ id, when: new Date(Date.now() + delayMs), data });
  };
  return {
    kickPump: () => once(JOB.pumpKick, 0),
    flushAmbientLater: (roomId, delayMs) => once(JOB.ambientFlush, delayMs, { roomId }),
    flushFollowLater: (routineId, delayMs) => once(JOB.followFlush, delayMs, { routineId }),
  };
}

export interface CallAccessors {
  read: IRead;
  http: IHttp;
  persis: IPersistence;
  modify?: IModify;
}

/** Build the core around the accessors of one call. */
export async function coreFor(appId: string, logger: ILogger, a: CallAccessors): Promise<Core> {
  const log = makeLog(logger);
  const config = await readConfig(a.read, log);
  const bot = await resolveBot(a.read, config, log);
  const chat = new RcChat(appId, a.read, a.modify, bot, { displayName: config.displayName, useAliases: config.useAliases }, log);
  return buildCore({
    appId,
    config,
    kv: new RcKV(a.read.getPersistenceReader(), a.persis),
    chat,
    http: new RcHttp(a.http),
    log,
    scheduler: makeScheduler(a.modify, log),
  });
}
