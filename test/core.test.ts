import { describe, expect, it } from "vitest";
import { canUse, checkSpend, crossPostRule } from "../app/src/core/access";
import { loadConfig, parseAdvanced, resolveSettings, type AppConfig } from "../app/src/config/config";
import { S, SETTINGS, type SettingId } from "../app/src/config/settings";
import { COMMANDS, helpText, parseCommand, parseSlashArgs } from "../app/src/core/commands";
import { attributionLine, footer, renderChecklist, splitMessage, transcriptLine } from "../app/src/core/format";
import { isMention } from "../app/src/core/inbound";
import { nextRun, validateSchedule } from "../app/src/core/routines";
import { Store } from "../app/src/store";
import type { Chat, ChatMessage, RoomInfo } from "../app/src/ports";
import { MemoryKV } from "./helpers/fakes";

const config = (settings: Partial<Record<SettingId, unknown>> = {}, advanced?: unknown): AppConfig =>
  loadConfig((id) => (id === S.advanced && advanced !== undefined ? JSON.stringify(advanced) : settings[id]));
const room = (id: string, type: RoomInfo["type"], isGroupDm = false): RoomInfo => ({ id, type, name: id, label: `#${id}`, isGroupDm, usernames: [] });
const msg = (over: Partial<ChatMessage>): ChatMessage => ({
  id: "m1",
  roomId: "r",
  text: "",
  ts: new Date("2026-01-02T03:04:05Z"),
  author: { id: "u", username: "alice" },
  files: [],
  ...over,
});

describe("config", () => {
  it("applies the package defaults", () => {
    const c = config();
    expect(c.runtime).toBe("managed-agents");
    expect(c.defaultModel).toBe("claude-opus-5-5");
    expect(c.sessions.channelSessions).toBe(true);
    expect(c.routines.minIntervalMinutes).toBe(60);
    expect(c.access.approvals).toBe("anyone");
    expect(c.advancedErrors).toEqual([]);
  });

  it("reads lists, numbers and choices from settings", () => {
    const c = config({
      [S.allowedRoles]: "user, ops\nadmin",
      [S.blockedUsers]: "@mallory",
      [S.monthlyLimit]: 250,
      [S.participation]: "mention_only",
      [S.effort]: "nonsense",
      [S.botUsername]: "@claude",
    });
    expect(c.access.allowedRoles).toEqual(["user", "ops", "admin"]);
    expect(c.access.blockedUsers).toEqual(["mallory"]);
    expect(c.spend.monthlyLimitUsd).toBe(250);
    expect(c.base.participation).toBe("mention_only");
    expect(c.base.effort).toBe("high");
    expect(c.botUsername).toBe("claude");
  });

  it("reports problems in the advanced JSON and ignores it", () => {
    expect(parseAdvanced("{nope").errors[0]).toMatch(/not valid JSON/);
    const bad = parseAdvanced(JSON.stringify({ channels: { "#eng": { bundles: ["missing"], colour: "red", effort: "huge" } }, extra: 1 }));
    expect(bad.errors).toEqual(
      expect.arrayContaining([
        "extra is not a known section",
        "channels.#eng.colour is not a known setting",
        expect.stringMatching(/channels.#eng.effort must be one of/),
        'channels.#eng.bundles names unknown bundle "missing"',
      ]),
    );
    expect(bad.advanced.channels).toEqual({});
    const c = config({}, { channels: { "#eng": { colour: "red" } } });
    expect(c.advancedErrors).toHaveLength(1);
    expect(resolveSettings(c, { id: "E", name: "eng", type: "c" }).participation).toBe("auto");
  });

  it("validates MCP servers, repositories and skills", () => {
    const { errors } = parseAdvanced(
      JSON.stringify({
        defaults: {
          mcpServers: [{ name: "bad name", url: "https://x" }, { name: "ok", url: "ftp://x" }],
          repositories: [{ url: "https://github.com/acme/app" }],
          skills: [{ type: "other", skill_id: "x" }],
        },
      }),
    );
    expect(errors).toHaveLength(4);
  });

  it("merges settings, defaults, bundles and channel blocks", () => {
    const c = config(
      { [S.webSearch]: true },
      {
        defaults: { instructions: "Be brief.", mcpServers: [{ name: "docs", url: "https://docs.example.com/mcp" }] },
        bundles: {
          engineering: {
            mcpServers: [{ name: "github", url: "https://api.githubcopilot.com/mcp/", permission: "auto" }],
            repositories: [{ url: "https://github.com/acme/app", token: "ghp_x" }],
          },
        },
        channels: {
          "#eng": { bundles: ["engineering"], participation: "mention_only", instructions: "Use the runbook." },
          ROOMID123: { model: "claude-sonnet-5-5" },
        },
        directMessages: { webSearch: false },
        groupDirectMessages: { enabled: false },
      },
    );
    const eng = resolveSettings(c, { id: "X", name: "eng", type: "c" });
    expect(eng.mcpServers.map((m) => m.name)).toEqual(["docs", "github"]);
    expect(eng.mcpServers[0].permission).toBe("always_ask");
    expect(eng.repositories).toHaveLength(1);
    expect(eng.participation).toBe("mention_only");
    expect(eng.instructions).toEqual(["Be brief.", "Use the runbook."]);
    expect(eng.webSearch).toBe(true);

    const byId = resolveSettings(c, { id: "ROOMID123", name: "whatever", type: "p" });
    expect(byId.model).toBe("claude-sonnet-5-5");
    expect(byId.mcpServers.map((m) => m.name)).toEqual(["docs"]);

    expect(resolveSettings(c, { id: "D", type: "d" }).webSearch).toBe(false);
    expect(resolveSettings(c, { id: "G", type: "d", isGroupDm: true }).enabled).toBe(false);

    const other = resolveSettings(c, { id: "Y", name: "random", type: "c" });
    expect(other.participation).toBe("auto");
    expect(other.hash).not.toBe(eng.hash);
    expect(resolveSettings(c, { id: "Y", name: "random", type: "c" }).hash).toBe(other.hash);
  });

  it("declares every setting once", () => {
    const ids = SETTINGS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.sort()).toEqual(Object.values(S).sort());
  });
});

describe("cross-channel posting", () => {
  const s = resolveSettings(config(), { id: "a", type: "c" });

  it("follows Claude Tag's rules", () => {
    expect(crossPostRule(room("a", "c"), room("b", "c"), s, true, "claude")).toEqual({ ok: true });
    expect(crossPostRule(room("a", "c"), room("b", "c"), s, false, "claude").ok).toBe(false);
    expect(crossPostRule(room("a", "c"), room("b", "p"), s, true, "claude").ok).toBe(false);
    expect(crossPostRule(room("a", "p"), room("b", "c"), s, true, "claude").ok).toBe(false);
    expect(crossPostRule(room("a", "d", true), room("b", "c"), s, true, "claude").ok).toBe(false);
    expect(crossPostRule(room("a", "d"), room("b", "c"), s, true, "claude")).toEqual({ ok: true, needsApproval: true });
    expect(crossPostRule(room("a", "c"), room("b", "c"), { ...s, allowCrossChannelPosting: false }, true, "claude").ok).toBe(false);
  });
});

describe("who can use Claude", () => {
  const users: Record<string, { id: string; username: string; roles: string[]; type?: string; active: boolean }> = {
    u1: { id: "u1", username: "alice", roles: ["user"], active: true },
    u2: { id: "u2", username: "gina", roles: ["guest"], active: true },
    u3: { id: "u3", username: "ops", roles: ["user", "ops"], active: true },
    u4: { id: "u4", username: "robot", roles: ["bot"], type: "bot", active: true },
  };
  const chat = { user: async (q: { id?: string }) => users[q.id!] } as unknown as Chat;
  const actor = (id: string) => ({ id, username: users[id].username });

  it("allows everyone but guests and bots by default", async () => {
    const c = config();
    expect((await canUse(c, chat, actor("u1"))).ok).toBe(true);
    expect(await canUse(c, chat, actor("u2"))).toEqual({ ok: false, reason: "guest" });
    expect(await canUse(c, chat, actor("u4"))).toEqual({ ok: false, reason: "bot" });
    expect((await canUse(config({ [S.allowGuests]: true }), chat, actor("u2"))).ok).toBe(true);
  });

  it("honours roles, allow and block lists", async () => {
    const c = config({ [S.allowedRoles]: "ops", [S.allowedUsers]: "alice", [S.blockedUsers]: "ops" });
    expect((await canUse(c, chat, actor("u1"))).ok).toBe(true);
    expect((await canUse(c, chat, actor("u3"))).ok).toBe(false);
    const roles = config({ [S.allowedRoles]: "ops" });
    expect((await canUse(roles, chat, actor("u3"))).ok).toBe(true);
    expect((await canUse(roles, chat, actor("u1"))).ok).toBe(false);
  });
});

describe("spend limits", () => {
  it("blocks when the monthly server or room limit is reached", async () => {
    const store = new Store(new MemoryKV());
    const c = config({ [S.monthlyLimit]: 10 }, { channels: { "#a": { monthlySpendLimitUsd: 2 } } });
    const s = resolveSettings(c, { id: "A", name: "a", type: "c" });
    await store.insertSession({
      id: "s1",
      key: "th:A:1",
      kind: "thread",
      profile: "worker",
      roomId: "A",
      threadId: "1",
      status: "active",
      title: null,
      model: "m",
      fast: false,
      createdBy: "alice",
      origin: "mention",
      configHash: "h",
      createdAt: 1,
      lastActivityAt: 1,
      costCents: 0,
    });
    expect((await checkSpend(c, store, "A", s)).ok).toBe(true);
    expect(await store.recordSessionCost("s1", 150)).toBe(150);
    expect(await store.recordSessionCost("s1", 250)).toBe(100);
    expect(await store.recordSessionCost("s1", 200)).toBe(0);
    expect(await store.monthSpendCents("A")).toBe(250);
    expect((await checkSpend(c, store, "A", s)).ok).toBe(false);
    expect((await checkSpend(c, store, "B", resolveSettings(c, { id: "B", name: "b", type: "c" }))).ok).toBe(true);
  });
});

describe("commands", () => {
  it("parses commands with and without a mention", () => {
    expect(parseCommand("@claude.bot !fast on", "claude.bot")).toEqual({ name: "fast", args: "on" });
    expect(parseCommand("@Claude.Bot: !status", "claude.bot")).toEqual({ name: "status", args: "" });
    expect(parseCommand("!fork #ops make a runbook\nwith steps", "claude.bot")).toEqual({ name: "fork", args: "#ops make a runbook\nwith steps" });
    expect(parseCommand("  !HELP ", "claude.bot")).toEqual({ name: "help", args: "" });
  });

  it("ignores unknown commands and ordinary text", () => {
    expect(parseCommand("!important please read", "claude.bot")).toBeNull();
    expect(parseCommand("@claude.bot what is !help", "claude.bot")).toBeNull();
    expect(parseCommand("@claude.botty !help", "claude.bot")).toBeNull();
    expect(parseCommand("hello", "claude.bot")).toBeNull();
  });

  it("tells slash commands from slash requests", () => {
    expect(parseSlashArgs([])).toEqual({ name: "help", args: "" });
    expect(parseSlashArgs(["Fast", "on"])).toEqual({ name: "fast", args: "on" });
    expect(parseSlashArgs(["!approve", "abc"])).toEqual({ name: "approve", args: "abc" });
    expect(parseSlashArgs(["summarize", "the", "week"])).toBeNull();
  });

  it("documents every command", () => {
    const help = helpText("claude.bot");
    for (const c of COMMANDS.filter((x) => x !== "unmute" && x !== "scheduled" && x !== "deny")) expect(help).toContain(`\`${c}`);
    expect(help).not.toContain(String.fromCharCode(0x2014));
  });
});

describe("mentions", () => {
  it("matches the bot username exactly", () => {
    expect(isMention(msg({ text: "@claude.bot hi" }), "claude.bot")).toBe(true);
    expect(isMention(msg({ text: "hey @Claude.Bot, look" }), "claude.bot")).toBe(true);
    expect(isMention(msg({ text: "ping @claude.bot." }), "claude.bot")).toBe(true);
    expect(isMention(msg({ text: "@claude.botanist hi" }), "claude.bot")).toBe(false);
    expect(isMention(msg({ text: "mail me at x@claude.bot" }), "claude.bot")).toBe(false);
  });
});

describe("format", () => {
  it("renders a checklist with a running hint", () => {
    const text = renderChecklist(
      [
        { text: "Read logs", status: "done" },
        { text: "Find cause", status: "in_progress" },
        { text: "Fix", status: "pending" },
      ],
      { title: "Checkout latency", running: true, stopHint: "working" },
    );
    expect(text).toContain("*Checkout latency*");
    expect(text).toContain(":white_check_mark: Done: Read logs");
    expect(text).toContain(":hourglass_flowing_sand: In progress: Find cause");
    expect(text.split("\n").at(-1)).toBe("_working_");
    expect(renderChecklist([{ text: "a", status: "done" }], { running: false, stopHint: "x" })).not.toContain("_x_");
  });

  it("splits long messages and keeps code fences balanced", () => {
    const code = "```\n" + "line of code\n".repeat(600) + "```";
    const parts = splitMessage(`Intro\n\n${code}\n\nOutro`, 1000);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) {
      expect(p.length).toBeLessThanOrEqual(1010);
      expect((p.match(/```/g) ?? []).length % 2).toBe(0);
    }
    expect(splitMessage("short")).toEqual(["short"]);
  });

  it("formats transcript lines, attribution and footer", () => {
    const line = transcriptLine(msg({ text: "hi", files: [{ id: "f", name: "a.png" }] }), "BOT");
    expect(line).toBe("[2026-01-02 03:04 UTC | id m1] @alice: hi [files: a.png]");
    expect(transcriptLine(msg({ text: "", attachmentText: "quoted", author: { id: "BOT", username: "claude.bot" } }), "BOT")).toContain(
      "Claude (you, earlier): quoted",
    );
    expect(attributionLine({ originLabel: "#eng", originLink: "https://x/y", requester: "alice" })).toBe("_Sent by Claude in [#eng](https://x/y) on behalf of @alice_");
    expect(attributionLine({ originLabel: "a direct message", approvedBy: "alice" })).toBe("_Sent by Claude, approved by @alice_");
    expect(footer("claude-opus-5-5", true)).toBe("_claude-opus-5-5 · fast · `/claude help`_");
  });
});

describe("routine schedules", () => {
  const from = new Date("2026-03-02T10:00:00Z");

  it("accepts hourly and slower schedules", () => {
    expect(validateSchedule("0 * * * *", "UTC", 60, from).toISOString()).toBe("2026-03-02T11:00:00.000Z");
    expect(validateSchedule("0 9 * * 1-5", "Europe/Berlin", 60, from).toISOString()).toBe("2026-03-03T08:00:00.000Z");
  });

  it("rejects schedules that run more often than the minimum", () => {
    expect(() => validateSchedule("*/30 * * * *", "UTC", 60, from)).toThrow(/at most once every 60 minutes/);
    expect(() => validateSchedule("0,30 9 * * *", "UTC", 60, from)).toThrow(/at most once/);
    expect(validateSchedule("*/30 * * * *", "UTC", 30, from)).toBeInstanceOf(Date);
  });

  it("rejects invalid expressions and timezones", () => {
    expect(() => validateSchedule("not a cron", "UTC", 60, from)).toThrow(/Invalid schedule/);
    expect(() => validateSchedule("0 9 * * *", "Mars/Olympus", 60, from)).toThrow(/Invalid schedule/);
  });

  it("computes the next run", () => {
    expect(nextRun("0 9 * * *", "UTC", from)?.toISOString()).toBe("2026-03-03T09:00:00.000Z");
    expect(nextRun("bad", "UTC", from)).toBeNull();
  });
});
