import { afterEach, describe, expect, it } from "vitest";
import { harness, type Harness } from "./helpers/harness.js";
import { defaultFakeScript, type FakeScript } from "../src/runtime/fake.js";

/** Default fake behaviour plus "DO <tool> {json}" to call a tool and "SLOW" for a long turn. */
const script: FakeScript = async (ctx) => {
  const m = /DO (\w+) (\{.*\})/.exec(ctx.text);
  if (m && ctx.spec.profile === "worker") {
    const r = await ctx.callTool(m[1], JSON.parse(m[2]));
    ctx.say(`TOOL ${m[1]}: ${r}`);
    return;
  }
  if (/SLOW/.test(ctx.text) && ctx.spec.profile === "worker") {
    ctx.say("step 1");
    await new Promise((r) => setTimeout(r, 300));
    ctx.say("step 2");
    return;
  }
  return defaultFakeScript(ctx);
};

let h: Harness;
afterEach(() => h?.close());

const textOf = (h: Harness, sessionId: string) =>
  h.runtime.sessions
    .get(sessionId)!
    .events.filter((e) => e.type === "user.message")
    .map((e) => e.content.map((c: any) => c.text ?? "").join(""))
    .join("\n---\n");

describe("channel mentions", () => {
  it("answers a quick question in a thread via the channel session", async () => {
    h = await harness({}, script);
    const msg = h.rc.say("GENERAL", h.alice, "@claude what's the deploy window?");
    await h.send(msg);
    const reply = await h.waitFor(() => h.rc.inThread(msg._id).find((m) => m.msg.includes("You said")));
    expect(reply.u.username).toBe("claude");
    expect(h.rc.messages.find((m) => m._id === msg._id)!.reactions?.[":eyes:"]).toBeTruthy();
    const ch = h.core.sessions.active("channel", "GENERAL", null)!;
    expect(ch.profile).toBe("router");
    expect(textOf(h, ch.id)).toContain(`message id: ${msg._id}`);
    expect(h.runtime.sessions.get(ch.id)!.systemNotes[0]).toContain("Participation mode: auto");
  });

  it("starts a working session with a live checklist and a footer", async () => {
    h = await harness({}, script);
    const msg = h.rc.say("GENERAL", h.alice, "@claude please investigate the checklist issue");
    await h.send(msg);
    const done = await h.waitFor(() => h.rc.inThread(msg._id).find((m) => m.msg.includes("Done. Last message")));
    const worker = h.core.sessions.active("thread", "GENERAL", msg._id)!;
    expect(worker.profile).toBe("worker");
    expect(worker.title).toBe("handling the request");
    await h.waitFor(() => h.rc.inThread(msg._id).find((m) => m._id === done._id && m.msg.includes("`!help`")));
    const checklist = h.rc.inThread(msg._id).find((m) => m.msg.includes("Fake task"))!;
    expect(checklist.msg).toContain(":white_check_mark: Done: Do the work");
    expect(checklist.msg).not.toContain("working…");
    expect(textOf(h, worker.id)).toContain("Brief from the channel session");
    expect(h.rc.inThread(msg._id).filter((m) => m.msg.includes("Fake task"))).toHaveLength(1);
  });

  it("lets anyone steer by replying, and respects !mute", async () => {
    h = await harness({}, script);
    const msg = h.rc.say("GENERAL", h.alice, "@claude please investigate the build");
    await h.send(msg);
    await h.waitFor(() => h.rc.inThread(msg._id).find((m) => m.msg.includes("Done. Last message")));
    await h.send(h.rc.say("GENERAL", h.bob, "also look at the flaky test", { tmid: msg._id }));
    await h.waitFor(() => h.rc.inThread(msg._id).find((m) => m.msg.includes("Last message: @bob: also look at the flaky test")));

    await h.send(h.rc.say("GENERAL", h.bob, "!mute", { tmid: msg._id }));
    await h.waitFor(() => h.rc.inThread(msg._id).find((m) => m.msg.includes("Muted")));
    const before = h.rc.byBot().length;
    await h.send(h.rc.say("GENERAL", h.bob, "chatting among ourselves", { tmid: msg._id }));
    await new Promise((r) => setTimeout(r, 100));
    expect(h.rc.byBot().length).toBe(before);
    await h.send(h.rc.say("GENERAL", h.bob, "@claude one more thing", { tmid: msg._id }));
    await h.waitFor(() => h.rc.inThread(msg._id).find((m) => m.msg.includes("one more thing")));
  });

  it("joins an existing thread when tagged there, with the thread as context", async () => {
    h = await harness({}, script);
    const root = h.rc.say("GENERAL", h.bob, "the nightly job failed again");
    await h.send(root);
    await h.send(h.rc.say("GENERAL", h.bob, "log says OOM", { tmid: root._id }));
    await h.send(h.rc.say("GENERAL", h.alice, "@claude can you look?", { tmid: root._id }));
    await h.waitFor(() => h.rc.inThread(root._id).find((m) => m.msg.includes("Done.")));
    const s = h.core.sessions.active("thread", "GENERAL", root._id)!;
    const sent = textOf(h, s.id);
    expect(sent).toContain("the nightly job failed again");
    expect(sent).toContain("log says OOM");
    expect(sent).toContain("you were tagged");
  });

  it("refuses guests", async () => {
    h = await harness({}, script);
    const gina = h.rc.users.get("U_GUEST")!;
    await h.send(h.rc.say("GENERAL", gina, "@claude hello"));
    const dm = await h.waitFor(() => h.rc.messages.find((m) => m.rid === "dm-gina"));
    expect(dm.msg).toContain("don't have access");
    expect(h.core.sessions.active("channel", "GENERAL", null)).toBeUndefined();
  });
});

describe("commands", () => {
  it("answers !help in a thread and !status by DM", async () => {
    h = await harness({}, script);
    const help = h.rc.say("GENERAL", h.alice, "@claude !help");
    await h.send(help);
    expect(h.rc.inThread(help._id)[0].msg).toContain("*Commands*");
    const status = h.rc.say("GENERAL", h.alice, "@claude !status");
    await h.send(status);
    const dm = h.rc.messages.find((m) => m.rid === "DM_ALICE" && m.msg.includes("Claude status for #general"))!;
    expect(dm.msg).toContain("Participation: auto");
  });

  it("changes participation, and thread_per_message starts a session per message", async () => {
    h = await harness({}, script);
    await h.send(h.rc.say("GENERAL", h.alice, "@claude !configure participation thread_per_message"));
    expect(h.core.store.channel("GENERAL").participation).toBe("thread_per_message");
    const plain = h.rc.say("GENERAL", h.bob, "the build is red");
    await h.send(plain);
    await h.waitFor(() => h.rc.inThread(plain._id).find((m) => m.msg.includes("Done.")));
  });

  it("refuses participation changes when an admin locked the channel", async () => {
    h = await harness({ channels: { "#general": { memberEdits: "block" } } }, script);
    const m = h.rc.say("GENERAL", h.alice, "@claude !configure participation always_awake");
    await h.send(m);
    expect(h.rc.inThread(m._id)[0].msg).toContain("locked");
    expect(h.core.store.channel("GENERAL").participation).toBeNull();
  });

  it("!fast on replaces the thread session with a fast one", async () => {
    h = await harness({}, script);
    const msg = h.rc.say("GENERAL", h.alice, "@claude please investigate perf");
    await h.send(msg);
    await h.waitFor(() => h.rc.inThread(msg._id).find((m) => m.msg.includes("Done.")));
    const first = h.core.sessions.active("thread", "GENERAL", msg._id)!;
    await h.send(h.rc.say("GENERAL", h.alice, "!fast on", { tmid: msg._id }));
    expect(h.core.sessions.active("thread", "GENERAL", msg._id)).toBeUndefined();
    expect(h.runtime.sessions.get(first.id)!.archived).toBe(true);
    await h.send(h.rc.say("GENERAL", h.alice, "go on", { tmid: msg._id }));
    const second = await h.waitFor(() => h.core.sessions.active("thread", "GENERAL", msg._id));
    expect(second.fast).toBe(true);
    expect(h.runtime.sessions.get(second.id)!.spec.fast).toBe(true);
  });
});

describe("direct messages", () => {
  it("works top-level in a DM, including files", async () => {
    h = await harness({}, script);
    await h.send(h.rc.say("DM_ALICE", h.alice, "hello there"));
    await h.waitFor(() => h.rc.messages.find((m) => m.rid === "DM_ALICE" && !m.tmid && m.msg.includes("Last message: @alice: hello there")));
    await h.send(h.rc.say("DM_ALICE", h.alice, "see attached", { files: [{ _id: "f1", name: "notes.pdf", type: "application/pdf", size: 10 }] }));
    const r = await h.waitFor(() => h.rc.messages.find((m) => m.rid === "DM_ALICE" && m.msg.includes("mounted at /mnt/session/uploads/")));
    expect(r.msg).toContain("notes.pdf");
    const s = h.core.sessions.active("dm", "DM_ALICE", null)!;
    const userMsgs = h.runtime.sessions.get(s.id)!.events.filter((e) => e.type === "user.message");
    expect(userMsgs.at(-1)!.content.some((c: any) => c.type === "document")).toBe(true);
  });
});

describe("approvals and stopping", () => {
  it("pauses a tool call until someone approves it", async () => {
    h = await harness({}, script);
    const msg = h.rc.say("GENERAL", h.alice, "@claude please investigate, this needs approval");
    await h.send(msg);
    const ask = await h.waitFor(() => h.rc.inThread(msg._id).find((m) => m.msg.includes("wants to use *bash*")));
    expect(ask.attachments?.[0].actions?.map((a) => a.text)).toEqual(["Approve", "Deny"]);
    const id = /!approve (\w+)/.exec(ask.msg)![1];
    await h.send(h.rc.say("GENERAL", h.bob, "steer while waiting", { tmid: msg._id }));
    await h.send(h.rc.say("GENERAL", h.bob, `@claude !approve ${id}`));
    await h.waitFor(() => h.rc.inThread(msg._id).find((m) => m.msg.includes("Approval result: allow")));
    expect(h.rc.messages.find((m) => m._id === ask._id)!.msg).toContain("Approved by @bob");
    // The message sent while the call was paused is delivered afterwards.
    await h.waitFor(() => h.rc.inThread(msg._id).find((m) => m.msg.includes("steer while waiting")));
  });

  it("only lets the requester approve in requester mode", async () => {
    h = await harness({ access: { approvals: "requester" } }, script);
    const msg = h.rc.say("GENERAL", h.alice, "@claude please investigate, this needs approval");
    await h.send(msg);
    const ask = await h.waitFor(() => h.rc.inThread(msg._id).find((m) => m.msg.includes("!approve")));
    const id = /!approve (\w+)/.exec(ask.msg)![1];
    const deny = h.rc.say("GENERAL", h.bob, `@claude !approve ${id}`, { tmid: msg._id });
    await h.send(deny);
    expect(h.rc.inThread(msg._id).at(-1)!.msg).toContain("Only @alice");
    await h.send(h.rc.say("GENERAL", h.alice, `!deny ${id} not now`, { tmid: msg._id }));
    await h.waitFor(() => h.rc.inThread(msg._id).find((m) => m.msg.includes("Approval result: deny")));
  });

  it("stops work on a stop reaction", async () => {
    h = await harness({}, script);
    await h.send(h.rc.say("DM_ALICE", h.alice, "SLOW job"));
    const first = await h.waitFor(() => h.rc.messages.find((m) => m.rid === "DM_ALICE" && m.msg === "step 1"));
    await h.send(first);
    await h.send({ ...first, reactions: { ":octagonal_sign:": { usernames: ["alice"] } } });
    await h.waitFor(() => h.rc.messages.find((m) => m.rid === "DM_ALICE" && m.msg.includes("Stopped by @alice")));
    await new Promise((r) => setTimeout(r, 350));
    expect(h.rc.messages.find((m) => m.msg === "step 2")).toBeUndefined();
  });

  it("sends edits as notes and closes the session when the thread root is deleted", async () => {
    h = await harness({}, script);
    const msg = h.rc.say("GENERAL", h.alice, "@claude please investigate the cache");
    await h.send(msg);
    await h.waitFor(() => h.rc.inThread(msg._id).find((m) => m.msg.includes("Done.")));
    const s = h.core.sessions.active("thread", "GENERAL", msg._id)!;
    await h.send({ ...msg, msg: "@claude please investigate the CDN", editedAt: new Date().toISOString() });
    await h.waitFor(() => h.runtime.sessions.get(s.id)!.systemNotes.some((n) => n.includes("investigate the CDN")));
    h.bridge.onDeleted({ rid: "GENERAL", _id: msg._id });
    await h.bridge.idle();
    expect(h.core.store.session(s.id)!.status).toBe("closed");
  });

  it("treats Rocket.Chat's removed-message stub for a thread root as a delete", async () => {
    h = await harness({}, script);
    const msg = h.rc.say("GENERAL", h.alice, "@claude please investigate the queue");
    await h.send(msg);
    await h.waitFor(() => h.rc.inThread(msg._id).find((m) => m.msg.includes("Done.")));
    const s = h.core.sessions.active("thread", "GENERAL", msg._id)!;
    await h.send({ ...msg, msg: "", t: "rm", editedAt: new Date().toISOString() });
    expect(h.core.store.session(s.id)!.status).toBe("closed");
    expect(h.runtime.sessions.get(s.id)!.archived).toBe(true);
  });
});

describe("other channels", () => {
  const post = (channel: string, text: string) => `DO post_message ${JSON.stringify({ channel, text })}`;

  it("posts into another public channel with attribution, and routes replies back", async () => {
    h = await harness({}, script);
    const msg = h.rc.say("GENERAL", h.alice, `@claude please investigate ${post("#announcements", "Deploy at 5pm")}`);
    await h.send(msg);
    const xp = await h.waitFor(() => h.rc.messages.find((m) => m.rid === "ANNOUNCE"));
    expect(xp.msg).toContain("Deploy at 5pm");
    expect(xp.msg).toContain("_Sent by Claude in [#general](https://chat.example.com/channel/general?msg=");
    expect(xp.msg).toContain("on behalf of @alice_");
    await h.waitFor(() => h.rc.inThread(msg._id).find((m) => m.msg.includes("TOOL post_message: Posted in #announcements")));
    const worker = h.core.sessions.active("thread", "GENERAL", msg._id)!;
    await h.send(h.rc.say("ANNOUNCE", h.bob, "can we do 6pm?", { tmid: xp._id }));
    await h.waitFor(() => textOf(h, worker.id).includes("can we do 6pm?"));
  });

  it("refuses from a private channel", async () => {
    h = await harness({ sessions: { channelSessions: false, streamIdleCloseSeconds: 1 } }, script);
    const msg = h.rc.say("SECRET", h.alice, `@claude ${post("#announcements", "leak")}`);
    await h.send(msg);
    const r = await h.waitFor(() => h.rc.inThread(msg._id).find((m) => m.msg.startsWith("TOOL post_message")));
    expect(r.msg).toContain("can't post into other channels");
    expect(h.rc.messages.find((m) => m.rid === "ANNOUNCE")).toBeUndefined();
  });

  it("asks for approval from a 1:1 DM", async () => {
    h = await harness({}, script);
    await h.send(h.rc.say("DM_ALICE", h.alice, post("#announcements", "Lunch is here")));
    const ask = await h.waitFor(() => h.rc.messages.find((m) => m.rid === "DM_ALICE" && m.msg.includes("wants to post in #announcements")));
    expect(h.rc.messages.find((m) => m.rid === "ANNOUNCE")).toBeUndefined();
    const id = /!approve (\w+)/.exec(ask.msg)![1];
    await h.send(h.rc.say("DM_ALICE", h.alice, `!approve ${id}`));
    const xp = await h.waitFor(() => h.rc.messages.find((m) => m.rid === "ANNOUNCE"));
    expect(xp.msg).toContain("_Sent by Claude, approved by @alice_");
  });
});

describe("routines, memory and outputs", () => {
  it("creates a routine, enforces the minimum interval and runs it", async () => {
    h = await harness({}, script);
    const bad = { title: "Spam", schedule_cron: "*/5 * * * *", timezone: "UTC", prompt: "x" };
    await h.send(h.rc.say("DM_ALICE", h.alice, `DO create_routine ${JSON.stringify(bad)}`));
    await h.waitFor(() => h.rc.messages.find((m) => m.msg.includes("at most once every 60 minutes")));
    const good = { title: "Standup digest", schedule_cron: "0 9 * * 1-5", timezone: "Europe/Berlin", prompt: "Summarize yesterday" };
    await h.send(h.rc.say("DM_ALICE", h.alice, `DO create_routine ${JSON.stringify(good)}`));
    await h.waitFor(() => h.rc.messages.find((m) => m.msg.includes("TOOL create_routine: Created routine")));
    const [r] = h.core.store.routinesInRoom("DM_ALICE");
    expect(r.createdBy).toBe("alice");
    h.core.store.updateRoutine(r.id, { nextRunAt: Date.now() - 1000 });
    await h.core.routines.tick();
    const anchor = await h.waitFor(() => h.rc.messages.find((m) => m.msg.includes(":alarm_clock: Routine: *Standup digest*")));
    await h.waitFor(() => h.rc.inThread(anchor._id).find((m) => m.msg.includes("Done.")));
    expect(h.core.store.routine(r.id)!.nextRunAt).toBeGreaterThan(Date.now());
  });

  it("runs webhook triggers only with the right secret", async () => {
    h = await harness({ http: { port: 0, publicUrl: "https://claude.example.com" } }, script);
    await h.send(h.rc.say("DM_ALICE", h.alice, `DO create_webhook_trigger ${JSON.stringify({ title: "CI failed", prompt: "Triage it" })}`));
    const reply = await h.waitFor(() => h.rc.messages.find((m) => m.msg.includes("TOOL create_webhook_trigger")));
    expect(reply.msg).toContain("https://claude.example.com/hooks/routines/");
    const [r] = h.core.store.routinesInRoom("DM_ALICE");
    expect((await h.core.routines.runWebhook(r.id, "wrong", "{}")).status).toBe(401);
    expect((await h.core.routines.runWebhook(r.id, r.secret!, '{"job":"build"}')).status).toBe(202);
    const anchor = await h.waitFor(() => h.rc.messages.find((m) => m.msg.includes("Webhook trigger: *CI failed*")));
    const s = await h.waitFor(() => h.core.sessions.active("thread", "DM_ALICE", anchor._id));
    await h.waitFor(() => textOf(h, s.id).includes('{"job":"build"}'));
  });

  it("forwards messages from a followed channel", async () => {
    h = await harness({}, script);
    const msg = h.rc.say("GENERAL", h.alice, `@claude please investigate DO follow_channel ${JSON.stringify({ channel: "#announcements", instructions: "flag outages" })}`);
    await h.send(msg);
    await h.waitFor(() => h.rc.inThread(msg._id).find((m) => m.msg.includes("TOOL follow_channel: Following #announcements")));
    await h.send(h.rc.say("ANNOUNCE", h.bob, "outage in eu-west"));
    const worker = h.core.sessions.active("thread", "GENERAL", msg._id)!;
    await h.waitFor(() => textOf(h, worker.id).includes("outage in eu-west"));
    expect(textOf(h, worker.id)).toContain("Forwarded from followed channel #announcements");
  });

  it("attaches files the agent writes to outputs", async () => {
    h = await harness({}, script);
    const msg = h.rc.say("GENERAL", h.alice, "@claude please investigate and write a report");
    await h.send(msg);
    await h.waitFor(() => h.rc.uploads.find((u) => u.filename === "report.md" && u.tmid === msg._id));
  });

  it("creates memory stores per place with the right access", async () => {
    h = await harness({}, script);
    await h.send(h.rc.say("GENERAL", h.alice, "@claude hi"));
    await h.waitFor(() => h.core.sessions.active("channel", "GENERAL", null));
    const ch = h.core.sessions.active("channel", "GENERAL", null)!;
    expect(h.runtime.sessions.get(ch.id)!.spec.memory.map((m) => m.access)).toEqual(["read_write", "read_write"]);
    const msg = h.rc.say("SECRET", h.alice, "@claude hi");
    await h.send(msg);
    const p = await h.waitFor(() => h.core.sessions.active("channel", "SECRET", null));
    expect(h.runtime.sessions.get(p.id)!.spec.memory.map((m) => m.access)).toEqual(["read_write", "read_only"]);
    await h.send(h.rc.say("DM_ALICE", h.alice, "hi"));
    const dm = await h.waitFor(() => h.core.sessions.active("dm", "DM_ALICE", null));
    expect(h.runtime.sessions.get(dm.id)!.spec.memory).toHaveLength(1);
    expect(h.core.store.memoryStores().map((m) => m.name).sort()).toEqual(["channel-general", "channel-secret", "dm-alice", "workspace-notes"]);
  });

  it("stops at the monthly spend limit", async () => {
    h = await harness({ channels: { "#general": { monthlySpendLimitUsd: 1 } } }, script);
    h.core.store.insertSession({ id: "old", key: "th:GENERAL:x", kind: "thread", profile: "worker", roomId: "GENERAL", threadId: "x", status: "closed", title: null, model: "m", fast: false, createdBy: "alice", origin: "mention", configHash: "h", createdAt: 1, lastActivityAt: 1 });
    h.core.store.recordSessionCost("old", 150);
    const msg = h.rc.say("GENERAL", h.alice, "@claude hi");
    await h.send(msg);
    expect(h.rc.inThread(msg._id)[0].msg).toContain("spend limit");
  });
});

describe("joining a channel", () => {
  it("introduces itself once", async () => {
    h = await harness({}, script);
    h.rc.addRoom({ _id: "NEW", t: "c", name: "new-room" });
    h.bridge.onSubscription("inserted", { _id: "s", rid: "NEW", t: "c", name: "new-room" });
    await h.bridge.idle();
    h.bridge.onSubscription("updated", { _id: "s", rid: "NEW", t: "c", name: "new-room" });
    await h.bridge.idle();
    const intros = h.rc.messages.filter((m) => m.rid === "NEW");
    expect(intros).toHaveLength(1);
    expect(intros[0].msg).toContain("Hi, I'm Claude");
    expect(intros[0].msg).toContain("@claude !help");
  });
});
