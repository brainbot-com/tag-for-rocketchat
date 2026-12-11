import type { AppConfig, EffectiveSettings } from "../config/config";
import type { Chat, RoomInfo } from "../ports";
import type { Store } from "../store";
import { formatUsd } from "./format";

export interface Actor {
  id: string;
  username: string;
  name?: string;
}

export type Decision = { ok: true } | { ok: false; reason: string };

/** Who may hand Claude work (Claude Tag's "restrict who can use Claude"). */
export async function canUse(config: AppConfig, chat: Chat, actor: Actor): Promise<Decision> {
  const a = config.access;
  if (a.blockedUsers.indexOf(actor.username) >= 0) return { ok: false, reason: "blocked" };
  if (a.allowedUsers.indexOf(actor.username) >= 0) return { ok: true };
  const user = await chat.user({ id: actor.id });
  const roles = user ? user.roles : [];
  if (user && (user.type === "bot" || user.type === "app")) return { ok: false, reason: "bot" };
  if (roles.indexOf("guest") >= 0 && !a.allowGuests) return { ok: false, reason: "guest" };
  if (a.allowedRoles.length === 0) return a.allowedUsers.length === 0 ? { ok: true } : { ok: false, reason: "not-allowed" };
  return roles.some((r) => a.allowedRoles.indexOf(r) >= 0) ? { ok: true } : { ok: false, reason: "not-allowed" };
}

/**
 * Where Claude may post from a conversation (mirrors Claude Tag):
 * public channel -> other public channels Claude is in; private channel / group DM -> nowhere else;
 * 1:1 DM -> public channels, each post approved by the person first.
 */
export function crossPostRule(
  origin: RoomInfo,
  target: RoomInfo,
  settings: EffectiveSettings,
  botIsMember: boolean,
  botUsername: string,
): Decision & { needsApproval?: boolean } {
  if (!settings.allowCrossChannelPosting) return { ok: false, reason: "Posting into other channels is turned off for this room." };
  if (target.type !== "c") return { ok: false, reason: `${target.label} is not a public channel; I only post into public channels.` };
  if (origin.type === "p" || origin.isGroupDm) return { ok: false, reason: "From a private channel or group DM I can't post into other channels." };
  if (!botIsMember) return { ok: false, reason: `I'm not a member of ${target.label}. Someone there can add me with /invite @${botUsername}.` };
  if (origin.type === "d") return { ok: true, needsApproval: true };
  return { ok: true };
}

/** Monthly spend limits for the whole server and for one room. */
export async function checkSpend(config: AppConfig, store: Store, roomId: string, settings: EffectiveSettings): Promise<Decision> {
  const org = config.spend.monthlyLimitUsd;
  if (org !== undefined) {
    const spent = await store.monthSpendCents();
    if (spent >= org * 100) return { ok: false, reason: `The monthly Claude spend limit (${formatUsd(org * 100)}) has been reached. An admin can raise it.` };
  }
  const room = settings.monthlySpendLimitUsd;
  if (room !== undefined) {
    const spent = await store.monthSpendCents(roomId);
    if (spent >= room * 100) return { ok: false, reason: `This room's monthly Claude spend limit (${formatUsd(room * 100)}) has been reached. An admin can raise it.` };
  }
  return { ok: true };
}
