import { describe, expect, it } from "vitest";
import { canUse, checkSpend, crossPostRule } from "../src/core/access.js";
import { parseConfig, resolveSettings } from "../src/config.js";
import type { RoomInfo } from "../src/core/chat.js";
import { Store } from "../src/store/db.js";

const room = (id: string, type: RoomInfo["type"], isGroupDm = false): RoomInfo => ({ id, type, name: id, label: `#${id}`, isGroupDm, usernames: [] });
const base = { rocketchat: { url: "http://rc:3000", username: "claude", password: "pw" } };

describe("cross-channel posting", () => {
  const c = parseConfig(base);
  const s = resolveSettings(c, { id: "a", type: "c" });

  it("follows Claude Tag's rules", () => {
    expect(crossPostRule(room("a", "c"), room("b", "c"), s, true)).toEqual({ ok: true });
    expect(crossPostRule(room("a", "c"), room("b", "c"), s, false).ok).toBe(false);
    expect(crossPostRule(room("a", "c"), room("b", "p"), s, true).ok).toBe(false);
    expect(crossPostRule(room("a", "p"), room("b", "c"), s, true).ok).toBe(false);
    expect(crossPostRule(room("a", "d", true), room("b", "c"), s, true).ok).toBe(false);
    expect(crossPostRule(room("a", "d"), room("b", "c"), s, true)).toEqual({ ok: true, needsApproval: true });
    expect(crossPostRule(room("a", "c"), room("b", "c"), { ...s, allowCrossChannelPosting: false }, true).ok).toBe(false);
  });
});

describe("who can use Claude", () => {
  const users: Record<string, any> = {
    u1: { _id: "u1", username: "alice", roles: ["user"] },
    u2: { _id: "u2", username: "gina", roles: ["guest"] },
    u3: { _id: "u3", username: "ops", roles: ["user", "ops"] },
    u4: { _id: "u4", username: "robot", roles: ["bot"], type: "bot" },
  };
  const chat = { user: async (id: string) => users[id] } as any;
  const actor = (id: string) => ({ id, username: users[id].username });

  it("allows everyone but guests and bots by default", async () => {
    const c = parseConfig(base);
    expect((await canUse(c, chat, actor("u1"))).ok).toBe(true);
    expect(await canUse(c, chat, actor("u2"))).toEqual({ ok: false, reason: "guest" });
    expect((await canUse(c, chat, actor("u4"))).ok).toBe(false);
    expect((await canUse(parseConfig({ ...base, access: { allowGuests: true } }), chat, actor("u2"))).ok).toBe(true);
  });

  it("honours roles, allow and block lists", async () => {
    const c = parseConfig({ ...base, access: { allowedRoles: ["ops"], allowedUsers: ["alice"], blockedUsers: ["ops"] } });
    expect((await canUse(c, chat, actor("u1"))).ok).toBe(true);
    expect((await canUse(c, chat, actor("u3"))).ok).toBe(false);
    const roles = parseConfig({ ...base, access: { allowedRoles: ["ops"] } });
    expect((await canUse(roles, chat, actor("u3"))).ok).toBe(true);
    expect((await canUse(roles, chat, actor("u1"))).ok).toBe(false);
  });
});

describe("spend limits", () => {
  it("blocks when the monthly server or room limit is reached", () => {
    const store = new Store(":memory:");
    const c = parseConfig({ ...base, spend: { monthlyLimitUsd: 10 }, channels: { "#a": { monthlySpendLimitUsd: 2 } } });
    const s = resolveSettings(c, { id: "A", name: "a", type: "c" });
    store.insertSession({ id: "s1", key: "th:A:1", kind: "thread", profile: "worker", roomId: "A", threadId: "1", status: "active", title: null, model: "m", fast: false, createdBy: "alice", origin: "mention", configHash: "h", createdAt: 1, lastActivityAt: 1 });
    expect(checkSpend(c, store, "A", s).ok).toBe(true);
    expect(store.recordSessionCost("s1", 150)).toBe(150);
    expect(store.recordSessionCost("s1", 250)).toBe(100);
    expect(store.monthSpendCents("A")).toBe(250);
    const d = checkSpend(c, store, "A", s);
    expect(d.ok).toBe(false);
    expect(checkSpend(c, store, "B", resolveSettings(c, { id: "B", name: "b", type: "c" })).ok).toBe(true);
    store.close();
  });
});
