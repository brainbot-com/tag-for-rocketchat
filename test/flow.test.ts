import { describe, expect, it } from "vitest";
import { harness, type Harness, type HarnessOptions } from "./helpers/harness";
import { defaultFakeScript, type FakeScript } from "../app/src/runtime/fake";
import { parseSlashArgs } from "../app/src/core/commands";
import type { Actor } from "../app/src/core/access";
import { S } from "../app/src/config/settings";
import { RuntimeError } from "../app/src/runtime/types";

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

const make = (opts: HarnessOptions = {}): Harness => harness({ script, ...opts });
const BOT = "@claude.bot";
const actor = (h: Harness, username: string): Actor => {
  const u = h.chat.userByName(username);
  return { id: u.id, username: u.username };
};
const approvalId = (text: string) => /approve (\w+)`/.exec(text)![1];

describe("channel mentions", () => {
  it("answers a quick question in a thread through the channel session", async () => {
    const h = make();
    const msg = h.chat.say("GENERAL", "alice", `${BOT} what's the deploy window?`);
    await h.send(msg);
    const reply = h.chat.inThread(msg.id).find((m) => m.text.includes("You said"))!;
    expect(reply.author.username).toBe("claude.bot");
    expect(h.chat.find(msg.id)!.reactions![":eyes:"]).toEqual(["claude.bot"]);
    const ch = (await h.core.sessions.active("channel", "GENERAL", null))!;
    expect(ch.profile).toBe("router");
    expect(h.sent(ch.id)).toContain(`message id: ${msg.id}`);
    expect(h.runtime.session(ch.id)!.systemNotes[0]).toContain("Participation mode: auto");
    expect(h.log.errors()).toEqual([]);
  });

  it("starts a working session with a live checklist, a task title and a footer", async () => {
    const h = make();
    const msg = h.chat.say("GENERAL", "alice", `${BOT} please investigate the checklist issue`);
    await h.send(msg);
    const worker = (await h.core.sessions.active("thread", "GENERAL", msg.id))!;
    expect(worker.profile).toBe("worker");
    expect(worker.title).toBe("handling the request");
    const thread = h.chat.inThread(msg.id);
    const done = thread.find((m) => m.text.includes("Done. Last message"))!;
    expect(done.text).toContain("`/claude help`");
    expect(done.alias).toBe("Claude [handling the request]");
    const checklists = thread.filter((m) => m.text.includes("Fake task"));
    expect(checklists).toHaveLength(1);
    expect(checklists[0].text).toContain(":white_check_mark: Done: Do the work");
    expect(checklists[0].text).not.toContain("working…");
    expect(checklists[0].blocks).toBeUndefined();
    expect(h.sent(worker.id)).toContain("Brief from the channel session");
    expect(h.log.errors()).toEqual([]);
  });

  it("lets anyone steer by replying, and respects !mute", async () => {
    const h = make();
    const msg = h.chat.say("GENERAL", "alice", `${BOT} please investigate the build`);
    await h.send(msg);
    await h.send(h.chat.say("GENERAL", "bob", "also look at the flaky test", { threadId: msg.id }));
    expect(h.chat.inThread(msg.id).some((m) => m.text.includes("Last message: @bob: also look at the flaky test"))).toBe(true);

    await h.send(h.chat.say("GENERAL", "bob", "!mute", { threadId: msg.id }));
    expect(h.chat.inThread(msg.id).some((m) => m.text.includes("Muted"))).toBe(true);
    const before = h.chat.byBot().length;
    await h.send(h.chat.say("GENERAL", "bob", "chatting among ourselves", { threadId: msg.id }));
    expect(h.chat.byBot().length).toBe(before);
    await h.send(h.chat.say("GENERAL", "bob", `${BOT} one more thing`, { threadId: msg.id }));
    expect(h.chat.inThread(msg.id).some((m) => m.text.includes("one more thing"))).toBe(true);
  });

  it("joins an existing thread when tagged there, with the thread as context", async () => {
    const h = make();
    const root = h.chat.say("GENERAL", "bob", "the nightly job failed again");
    await h.send(root);
    await h.send(h.chat.say("GENERAL", "bob", "log says OOM", { threadId: root.id }));
    await h.send(h.chat.say("GENERAL", "alice", `${BOT} can you look?`, { threadId: root.id }));
    expect(h.chat.inThread(root.id).some((m) => m.text.includes("Done."))).toBe(true);
    const s = (await h.core.sessions.active("thread", "GENERAL", root.id))!;
    const sent = h.sent(s.id);
    expect(sent).toContain("the nightly job failed again");
    expect(sent).toContain("log says OOM");
    expect(sent).toContain("you were tagged");
  });

  it("refuses guests privately and only once an hour", async () => {
    const h = make();
    await h.send(h.chat.say("GENERAL", "gina", `${BOT} hello`));
    await h.send(h.chat.say("GENERAL", "gina", `${BOT} hello again`));
    const notes = h.chat.ephemerals.filter((e) => e.userId === "U_GINA");
    expect(notes).toHaveLength(1);
    expect(notes[0].text).toContain("don't have access");
    expect(await h.core.sessions.active("channel", "GENERAL", null)).toBeUndefined();
  });

  it("ignores rooms it is not a member of", async () => {
    const h = make();
    await h.send(h.chat.say("RANDOM", "alice", `${BOT} hello`));
    expect(h.chat.byBot()).toHaveLength(0);
  });

  it("works in group DMs in a thread under the message", async () => {
    const h = make();
    const msg = h.chat.say("GDM", "bob", `${BOT} plan the offsite`);
    await h.send(msg);
    expect(h.chat.inThread(msg.id).some((m) => m.text.includes("Done."))).toBe(true);
    const s = (await h.core.sessions.active("thread", "GDM", msg.id))!;
    expect(h.runtime.session(s.id)!.spec.memory).toHaveLength(1);
  });
});

describe("ambient participation", () => {
  it("batches untagged messages for the channel session after a mention", async () => {
    const h = make();
    await h.send(h.chat.say("GENERAL", "alice", `${BOT} hi`));
    await h.send(h.chat.say("GENERAL", "bob", "is the deploy done?"), { jobs: false });
    await h.send(h.chat.say("GENERAL", "alice", "not yet"), { jobs: false });
    expect(h.scheduler.jobs).toHaveLength(1);
    const before = h.chat.byBot().length;
    await h.drain();
    const ch = (await h.core.sessions.active("channel", "GENERAL", null))!;
    const last = h.sent(ch.id).split("\n---\n").pop()!;
    expect(last).toContain("is the deploy done?");
    expect(last).toContain("not yet");
    expect(last).toContain("did not tag you");
    // The fake router answers NO_REPLY to untagged messages.
    expect(h.chat.byBot().length).toBe(before);
  });

  it("stays out of channels nobody has involved it in (auto mode)", async () => {
    const h = make();
    await h.send(h.chat.say("GENERAL", "bob", "just chatting"));
    expect(h.scheduler.jobs).toHaveLength(0);
    expect(await h.core.sessions.active("channel", "GENERAL", null)).toBeUndefined();
  });

  it("reads everything in always_awake mode", async () => {
    const h = make({ settings: { [S.participation]: "always_awake" } });
    await h.send(h.chat.say("GENERAL", "bob", "just chatting"));
    const ch = (await h.core.sessions.active("channel", "GENERAL", null))!;
    expect(h.sent(ch.id)).toContain("just chatting");
  });
});

describe("commands", () => {
  it("answers !help in a thread and !status privately", async () => {
    const h = make();
    const help = h.chat.say("GENERAL", "alice", `${BOT} !help`);
    await h.send(help);
    expect(h.chat.inThread(help.id)[0].text).toContain("*Commands*");
    await h.send(h.chat.say("GENERAL", "alice", `${BOT} !status`));
    const status = h.chat.ephemerals.find((e) => e.userId === "U_ALICE" && e.text.includes("Claude status for #general"))!;
    expect(status.text).toContain("Participation: auto");
  });

  it("changes participation, and thread_per_message starts a session per message", async () => {
    const h = make();
    await h.send(h.chat.say("GENERAL", "alice", `${BOT} !configure participation thread_per_message`));
    expect((await h.core.store.channel("GENERAL")).participation).toBe("thread_per_message");
    const plain = h.chat.say("GENERAL", "bob", "the build is red");
    await h.send(plain);
    expect(h.chat.inThread(plain.id).some((m) => m.text.includes("Done."))).toBe(true);
  });

  it("refuses participation changes when an admin locked the channel", async () => {
    const h = make({ advanced: { channels: { "#general": { memberEdits: "block" } } } });
    const m = h.chat.say("GENERAL", "alice", `${BOT} !configure participation always_awake`);
    await h.send(m);
    expect(h.chat.inThread(m.id)[0].text).toContain("locked");
    expect((await h.core.store.channel("GENERAL")).participation).toBeNull();
  });

  it("!fast on replaces the thread session with a fast one", async () => {
    const h = make();
    const msg = h.chat.say("GENERAL", "alice", `${BOT} please investigate perf`);
    await h.send(msg);
    const first = (await h.core.sessions.active("thread", "GENERAL", msg.id))!;
    await h.send(h.chat.say("GENERAL", "alice", "!fast on", { threadId: msg.id }));
    expect(await h.core.sessions.active("thread", "GENERAL", msg.id)).toBeUndefined();
    expect(h.runtime.session(first.id)!.archived).toBe(true);
    await h.send(h.chat.say("GENERAL", "alice", "go on", { threadId: msg.id }));
    const second = (await h.core.sessions.active("thread", "GENERAL", msg.id))!;
    expect(second.fast).toBe(true);
    expect(h.runtime.session(second.id)!.spec.fast).toBe(true);
    expect(h.chat.inThread(msg.id).at(-1)!.text).toContain("fast");
  });

  it("!restart closes the session and the next reply rereads the thread", async () => {
    const h = make();
    const msg = h.chat.say("GENERAL", "alice", `${BOT} please investigate the queue`);
    await h.send(msg);
    const first = (await h.core.sessions.active("thread", "GENERAL", msg.id))!;
    await h.send(h.chat.say("GENERAL", "alice", "!restart", { threadId: msg.id }));
    expect((await h.core.store.session(first.id))!.status).toBe("closed");
    await h.send(h.chat.say("GENERAL", "alice", "try again", { threadId: msg.id }));
    const second = (await h.core.sessions.active("thread", "GENERAL", msg.id))!;
    expect(second.id).not.toBe(first.id);
    expect(h.sent(second.id)).toContain("please investigate the queue");
  });
});

describe("slash command, message action and panel", () => {
  it("/claude <request> posts the request and works in the thread under it", async () => {
    const h = make();
    const room = (await h.chat.room("GENERAL"))!;
    expect(await h.core.router.slashRequest(room, actor(h, "alice"), null, "summarize today")).toBeUndefined();
    await h.drain();
    const anchor = h.chat.inRoom("GENERAL", { topLevel: true }).find((m) => m.text === "@alice asked Claude: summarize today")!;
    expect(h.chat.inThread(anchor.id).some((m) => m.text.includes("Done."))).toBe(true);
    const s = (await h.core.sessions.active("thread", "GENERAL", anchor.id))!;
    expect(s.origin).toBe("slash");
    expect(s.createdBy).toBe("alice");
  });

  it("/claude <request> in a 1:1 DM goes to the DM session", async () => {
    const h = make();
    const room = (await h.chat.room("DM_ALICE"))!;
    await h.core.router.slashRequest(room, actor(h, "alice"), null, "what's on my plate");
    await h.drain();
    expect(await h.core.sessions.active("dm", "DM_ALICE", null)).toBeDefined();
    expect(h.chat.inRoom("DM_ALICE").some((m) => m.text.includes("what's on my plate"))).toBe(true);
  });

  it("/claude refuses rooms Claude is not in and people without access", async () => {
    const h = make();
    const random = (await h.chat.room("RANDOM"))!;
    expect(await h.core.router.slashRequest(random, actor(h, "alice"), null, "hi")).toContain("not a member");
    const general = (await h.chat.room("GENERAL"))!;
    expect(await h.core.router.slashRequest(general, actor(h, "gina"), null, "hi")).toContain("don't have access");
  });

  it("slash commands answer privately and open views", async () => {
    const h = make();
    const room = (await h.chat.room("GENERAL"))!;
    const ctx = { room, author: actor(h, "alice"), threadId: null, triggerId: "trig", via: "slash" as const };
    await h.core.commands.run(parseSlashArgs([])!, ctx);
    expect(h.chat.ephemerals.at(-1)!.text).toContain("*Commands*");
    await h.core.commands.run(parseSlashArgs(["configure"])!, ctx);
    expect(h.chat.views.at(-1)!.kind).toBe("modal");
    expect(h.chat.views.at(-1)!.view.id).toBe("configure:GENERAL");
    await h.core.commands.run(parseSlashArgs(["panel"])!, ctx);
    expect(h.chat.views.at(-1)!.kind).toBe("contextualBar");
    expect(parseSlashArgs(["summarize", "this"])).toBeNull();
  });

  it("Ask Claude opens a modal and starts work in the thread of that message", async () => {
    const h = make();
    const m = h.chat.say("GENERAL", "bob", "Q3 numbers are in the sheet");
    await h.send(m);
    const user = actor(h, "alice");
    const open = await h.core.interactions.actionButton({ actionId: "claude_ask_message", user, triggerId: "t1", roomId: "GENERAL", messageId: m.id });
    expect(open.kind).toBe("modal");
    const viewId = open.kind === "modal" ? open.view.id : "";
    const empty = await h.core.interactions.viewSubmit({ viewId, state: { request: { text: " " } }, user, triggerId: "t2" });
    expect(empty.kind).toBe("errors");
    const ok = await h.core.interactions.viewSubmit({ viewId, state: { request: { text: "summarize this" } }, user, triggerId: "t2" });
    expect(ok.kind).toBe("none");
    await h.drain();
    const s = (await h.core.sessions.active("thread", "GENERAL", m.id))!;
    expect(s.origin).toBe("ask");
    expect(h.sent(s.id)).toContain("About this message from @bob");
    expect(h.sent(s.id)).toContain("Request from @alice: summarize this");
    expect(h.chat.inThread(m.id).some((x) => x.text.includes("Done."))).toBe(true);
  });

  it("Ask Claude tells people without access privately", async () => {
    const h = make();
    const m = h.chat.say("GENERAL", "bob", "hello");
    const res = await h.core.interactions.actionButton({ actionId: "claude_ask_message", user: actor(h, "gina"), triggerId: "t", roomId: "GENERAL", messageId: m.id });
    expect(res.kind).toBe("none");
    expect(h.chat.ephemerals.at(-1)!.text).toContain("don't have access");
  });

  it("the room panel shows state and changes participation", async () => {
    const h = make();
    const user = actor(h, "alice");
    const open = await h.core.interactions.actionButton({ actionId: "claude_room_panel", user, triggerId: "t", roomId: "GENERAL" });
    expect(open.kind).toBe("contextualBar");
    const view = open.kind === "contextualBar" ? open.view : undefined;
    expect(view!.id).toBe("claude_panel:GENERAL");
    const res = await h.core.interactions.blockAction({
      actionId: "participation",
      value: "mention_only",
      user,
      triggerId: "t",
      container: { type: "view", id: view!.id },
    });
    expect(res.kind).toBe("updateContextualBar");
    expect(JSON.stringify(res)).toContain("Participation in #general is now mention_only");
    expect((await h.core.store.channel("GENERAL")).participation).toBe("mention_only");
  });
});

describe("direct messages", () => {
  it("works top-level in a DM, including files", async () => {
    const h = make();
    await h.send(h.chat.say("DM_ALICE", "alice", "hello there"));
    expect(h.chat.inRoom("DM_ALICE", { topLevel: true }).some((m) => m.text.includes("Last message: @alice: hello there"))).toBe(true);
    await h.send(h.chat.say("DM_ALICE", "alice", "see attached", { files: [{ id: "f1", name: "notes.pdf", type: "application/pdf" }] }));
    const r = h.chat.inRoom("DM_ALICE").find((m) => m.text.includes("mounted at /mnt/session/uploads/"))!;
    expect(r.text).toContain("notes.pdf");
    const s = (await h.core.sessions.active("dm", "DM_ALICE", null))!;
    const msgs = h.runtime.session(s.id)!.events.filter((e) => e.type === "user.message");
    expect((msgs.at(-1)!.content as { type: string }[]).some((c) => c.type === "document")).toBe(true);
  });
});

describe("approvals and stopping", () => {
  it("pauses a tool call until someone presses Approve", async () => {
    const h = make();
    const msg = h.chat.say("GENERAL", "alice", `${BOT} please investigate, this needs approval`);
    await h.send(msg);
    const ask = h.chat.inThread(msg.id).find((m) => m.text.includes("wants to use *bash*"))!;
    const elements = (ask.blocks![0] as { elements: { actionId: string }[] }).elements;
    expect(elements.map((e) => e.actionId)).toEqual(["approve", "deny"]);
    const id = approvalId(ask.text);
    await h.send(h.chat.say("GENERAL", "bob", "steer while waiting", { threadId: msg.id }));
    await h.core.interactions.blockAction({ actionId: "approve", value: id, user: actor(h, "bob"), triggerId: "t", container: { type: "message", id: ask.id }, roomId: "GENERAL" });
    await h.drain();
    expect(h.chat.inThread(msg.id).some((m) => m.text.includes("Approval result: allow"))).toBe(true);
    expect(h.chat.find(ask.id)!.text).toContain("Approved by @bob");
    expect(h.chat.find(ask.id)!.blocks).toBeUndefined();
    // The message sent while the call was paused is delivered afterwards.
    expect(h.chat.inThread(msg.id).some((m) => m.text.includes("steer while waiting"))).toBe(true);
  });

  it("only lets the requester answer in requester mode", async () => {
    const h = make({ settings: { [S.approvals]: "requester" } });
    const msg = h.chat.say("GENERAL", "alice", `${BOT} please investigate, this needs approval`);
    await h.send(msg);
    const ask = h.chat.inThread(msg.id).find((m) => m.text.includes("approve"))!;
    const id = approvalId(ask.text);
    await h.send(h.chat.say("GENERAL", "bob", `${BOT} !approve ${id}`, { threadId: msg.id }));
    expect(h.chat.inThread(msg.id).at(-1)!.text).toContain("Only @alice");
    await h.send(h.chat.say("GENERAL", "alice", `!deny ${id} not now`, { threadId: msg.id }));
    expect(h.chat.inThread(msg.id).some((m) => m.text.includes("Approval result: deny"))).toBe(true);
    expect(h.chat.find(ask.id)!.text).toContain("Denied by @alice: not now");
  });

  it("expires approvals nobody answered", async () => {
    const h = make();
    const msg = h.chat.say("GENERAL", "alice", `${BOT} please investigate, this needs approval`);
    await h.send(msg);
    const [pending] = await h.core.store.pendingApprovals();
    await h.core.store.put(`a:${pending.id}`, { ...pending, createdAt: Date.now() - 2 * 3600000 }, [`a-session:${pending.sessionId}`]);
    await h.core.sessions.sweepApprovals();
    await h.drain();
    expect((await h.core.store.approval(pending.id))!.status).toBe("expired");
    expect(h.chat.inThread(msg.id).some((m) => m.text.includes("Approval result: deny"))).toBe(true);
  });

  it("stops work on a stop reaction", async () => {
    const h = make();
    const msg = h.chat.say("DM_ALICE", "alice", "SLOW job");
    await h.core.router.onMessage(msg);
    const first = await h.pollUntil(() => h.chat.inRoom("DM_ALICE").find((m) => m.text === "step 1"));
    await h.core.router.onReaction(first, actor(h, "alice"), ":octagonal_sign:", true);
    await h.drain();
    expect(h.chat.inRoom("DM_ALICE").some((m) => m.text.includes("Stopped by @alice"))).toBe(true);
    expect(h.chat.messages.find((m) => m.text === "step 2")).toBeUndefined();
  });

  it("stops work with the Stop button on the checklist", async () => {
    const h = make({
      script: async (ctx) => {
        if (ctx.spec.profile !== "worker") return defaultFakeScript(ctx);
        await ctx.callTool("update_checklist", { title: "Long job", items: [{ text: "Step", status: "in_progress" }] });
        await new Promise((r) => setTimeout(r, 300));
        ctx.say("finished");
      },
    });
    const msg = h.chat.say("GENERAL", "alice", `${BOT} please investigate slowly`);
    await h.core.router.onMessage(msg);
    const cl = await h.pollUntil(() => h.chat.inThread(msg.id).find((m) => m.text.includes("Long job")));
    const stop = (cl.blocks![0] as { elements: { actionId: string; value: string }[] }).elements[0];
    expect(stop.actionId).toBe("stop");
    await h.core.interactions.blockAction({ actionId: "stop", value: stop.value, user: actor(h, "bob"), triggerId: "t", container: { type: "message", id: cl.id }, roomId: "GENERAL" });
    await h.drain();
    expect(h.chat.inThread(msg.id).some((m) => m.text.includes("Stopped by @bob"))).toBe(true);
    expect(h.chat.messages.find((m) => m.text.startsWith("finished"))).toBeUndefined();
  });

  it("sends edits as notes and closes the session when the thread root is deleted", async () => {
    const h = make();
    const msg = h.chat.say("GENERAL", "alice", `${BOT} please investigate the cache`);
    await h.send(msg);
    const s = (await h.core.sessions.active("thread", "GENERAL", msg.id))!;
    await h.core.router.onEdited({ ...msg, text: `${BOT} please investigate the CDN`, editedAt: new Date() });
    await h.drain();
    expect(h.runtime.session(s.id)!.systemNotes.some((n) => n.includes("investigate the CDN"))).toBe(true);
    await h.core.router.onDeleted("GENERAL", msg.id);
    expect((await h.core.store.session(s.id))!.status).toBe("closed");
    expect(h.runtime.session(s.id)!.archived).toBe(true);
  });

  it("treats Rocket.Chat's removed-message stub for a thread root as a delete", async () => {
    const h = make();
    const msg = h.chat.say("GENERAL", "alice", `${BOT} please investigate the queue`);
    await h.send(msg);
    const s = (await h.core.sessions.active("thread", "GENERAL", msg.id))!;
    await h.send({ ...msg, text: "", type: "rm" });
    expect((await h.core.store.session(s.id))!.status).toBe("closed");
  });
});

describe("other channels", () => {
  const post = (channel: string, text: string) => `DO post_message ${JSON.stringify({ channel, text })}`;

  it("posts into another public channel with attribution, and routes replies back", async () => {
    const h = make();
    const msg = h.chat.say("GENERAL", "alice", `${BOT} please investigate ${post("#announcements", "Deploy at 5pm")}`);
    await h.send(msg);
    const xp = h.chat.inRoom("ANNOUNCE")[0];
    expect(xp.text).toContain("Deploy at 5pm");
    expect(xp.text).toContain(`_Sent by Claude in [#general](https://chat.example.com/channel/general?msg=${msg.id})`);
    expect(xp.text).toContain("on behalf of @alice_");
    expect(h.chat.inThread(msg.id).some((m) => m.text.includes("TOOL post_message: Posted in #announcements"))).toBe(true);
    const worker = (await h.core.sessions.active("thread", "GENERAL", msg.id))!;
    await h.send(h.chat.say("ANNOUNCE", "bob", "can we do 6pm?", { threadId: xp.id }));
    expect(h.sent(worker.id)).toContain("can we do 6pm?");
  });

  it("refuses from a private channel", async () => {
    const h = make({ settings: { [S.channelSessions]: false } });
    const msg = h.chat.say("SECRET", "alice", `${BOT} ${post("#announcements", "leak")}`);
    await h.send(msg);
    const r = h.chat.inThread(msg.id).find((m) => m.text.startsWith("TOOL post_message"))!;
    expect(r.text).toContain("can't post into other channels");
    expect(h.chat.inRoom("ANNOUNCE")).toHaveLength(0);
  });

  it("asks the person for approval from a 1:1 DM", async () => {
    const h = make();
    await h.send(h.chat.say("DM_ALICE", "alice", post("#announcements", "Lunch is here")));
    const ask = h.chat.inRoom("DM_ALICE").find((m) => m.text.includes("wants to post in #announcements"))!;
    expect(h.chat.inRoom("ANNOUNCE")).toHaveLength(0);
    await h.send(h.chat.say("DM_ALICE", "alice", `!approve ${approvalId(ask.text)}`));
    const xp = h.chat.inRoom("ANNOUNCE")[0];
    expect(xp.text).toContain("Lunch is here");
    expect(xp.text).toContain("_Sent by Claude, approved by @alice_");
    expect(h.chat.inRoom("DM_ALICE").some((m) => m.text.includes("TOOL post_message: Posted in #announcements"))).toBe(true);
  });
});

describe("routines, memory and outputs", () => {
  it("creates a routine, enforces the minimum interval and runs it", async () => {
    const h = make();
    const bad = { title: "Spam", schedule_cron: "*/5 * * * *", timezone: "UTC", prompt: "x" };
    await h.send(h.chat.say("DM_ALICE", "alice", `DO create_routine ${JSON.stringify(bad)}`));
    expect(h.chat.messages.some((m) => m.text.includes("at most once every 60 minutes"))).toBe(true);
    const good = { title: "Standup digest", schedule_cron: "0 9 * * 1-5", timezone: "Europe/Berlin", prompt: "Summarize yesterday" };
    await h.send(h.chat.say("DM_ALICE", "alice", `DO create_routine ${JSON.stringify(good)}`));
    expect(h.chat.messages.some((m) => m.text.includes("TOOL create_routine: Created routine"))).toBe(true);
    const [r] = await h.core.store.routinesInRoom("DM_ALICE");
    expect(r.createdBy).toBe("alice");
    await h.core.store.updateRoutine(r.id, { nextRunAt: Date.now() - 1000 });
    await h.core.routines.tick();
    await h.drain();
    const anchor = h.chat.messages.find((m) => m.text.includes(":alarm_clock: Routine: *Standup digest*"))!;
    expect(h.chat.inThread(anchor.id).some((m) => m.text.includes("Done."))).toBe(true);
    expect((await h.core.store.routine(r.id))!.nextRunAt).toBeGreaterThan(Date.now());
  });

  it("runs webhook triggers only with the right secret", async () => {
    const h = make();
    await h.send(h.chat.say("DM_ALICE", "alice", `DO create_webhook_trigger ${JSON.stringify({ title: "CI failed", prompt: "Triage it" })}`));
    const reply = h.chat.messages.find((m) => m.text.includes("TOOL create_webhook_trigger"))!;
    expect(reply.text).toContain("https://chat.example.com/api/apps/public/app-test/routines/");
    const [r] = await h.core.store.routinesInRoom("DM_ALICE");
    expect((await h.core.routines.acceptWebhook(r.id, "wrong")).status).toBe(401);
    expect((await h.core.routines.acceptWebhook("nope", r.secret!)).status).toBe(404);
    const ok = await h.core.routines.acceptWebhook(r.id, r.secret!);
    expect(ok.status).toBe(202);
    await h.core.routines.run(ok.routine!, '{"job":"build"}');
    await h.drain();
    const anchor = h.chat.messages.find((m) => m.text.includes("Webhook trigger: *CI failed*"))!;
    const s = (await h.core.sessions.active("thread", "DM_ALICE", anchor.id))!;
    expect(h.sent(s.id)).toContain('{"job":"build"}');
    await h.core.routines.update(r.id, { enabled: false });
    expect((await h.core.routines.acceptWebhook(r.id, r.secret!)).status).toBe(409);
  });

  it("forwards messages from a followed channel", async () => {
    const h = make();
    const follow = `DO follow_channel ${JSON.stringify({ channel: "#announcements", instructions: "flag outages" })}`;
    const msg = h.chat.say("GENERAL", "alice", `${BOT} please investigate ${follow}`);
    await h.send(msg);
    expect(h.chat.inThread(msg.id).some((m) => m.text.includes("TOOL follow_channel: Following #announcements"))).toBe(true);
    await h.send(h.chat.say("ANNOUNCE", "bob", "outage in eu-west"));
    const worker = (await h.core.sessions.active("thread", "GENERAL", msg.id))!;
    expect(h.sent(worker.id)).toContain("outage in eu-west");
    expect(h.sent(worker.id)).toContain("Forwarded from followed channel #announcements");
  });

  it("attaches files the agent writes to outputs", async () => {
    const h = make();
    const msg = h.chat.say("GENERAL", "alice", `${BOT} please investigate and write a report`);
    await h.send(msg);
    expect(h.chat.uploads.find((u) => u.filename === "report.md" && u.threadId === msg.id)).toBeDefined();
  });

  it("creates memory stores per place with the right access", async () => {
    const h = make();
    await h.send(h.chat.say("GENERAL", "alice", `${BOT} hi`));
    const ch = (await h.core.sessions.active("channel", "GENERAL", null))!;
    expect(h.runtime.session(ch.id)!.spec.memory.map((m) => m.access)).toEqual(["read_write", "read_write"]);
    await h.send(h.chat.say("SECRET", "alice", `${BOT} hi`));
    const p = (await h.core.sessions.active("channel", "SECRET", null))!;
    expect(h.runtime.session(p.id)!.spec.memory.map((m) => m.access)).toEqual(["read_write", "read_only"]);
    await h.send(h.chat.say("DM_ALICE", "alice", "hi"));
    const dm = (await h.core.sessions.active("dm", "DM_ALICE", null))!;
    expect(h.runtime.session(dm.id)!.spec.memory).toHaveLength(1);
    expect((await h.core.store.memoryStores()).map((m) => m.name).sort()).toEqual(["channel-general", "channel-secret", "dm-alice", "workspace-notes"]);
  });

  it("stops at the monthly spend limit", async () => {
    const h = make({ advanced: { channels: { "#general": { monthlySpendLimitUsd: 1 } } } });
    await h.core.store.insertSession({
      id: "old",
      key: "th:GENERAL:x",
      kind: "thread",
      profile: "worker",
      roomId: "GENERAL",
      threadId: "x",
      status: "closed",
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
    await h.core.store.recordSessionCost("old", 150);
    await h.send(h.chat.say("GENERAL", "alice", `${BOT} hi`));
    expect(h.chat.ephemerals.at(-1)!.text).toContain("spend limit");
    expect(await h.core.sessions.active("channel", "GENERAL", null)).toBeUndefined();
  });
});

describe("admin views", () => {
  it("shows spend, audit, sessions and memory to admins only, privately", async () => {
    const h = make();
    await h.send(h.chat.say("GENERAL", "alice", `${BOT} please investigate the build`));
    const room = (await h.chat.room("GENERAL"))!;
    const run = async (username: string, args: string[]) => {
      await h.core.commands.run(parseSlashArgs(args)!, { room, author: actor(h, username), threadId: null, via: "slash" });
      return h.chat.ephemerals.at(-1)!;
    };
    expect((await run("alice", ["admin", "usage"])).text).toContain("Only Rocket.Chat admins");
    const usage = await run("root", ["admin", "usage"]);
    expect(usage.userId).toBe("U_ADMIN");
    expect(usage.text).toMatch(/\*Claude spend in \d{4}-\d{2}\*: \$\d+\.\d\d/);
    expect(usage.text).toContain("#general");
    expect((await run("root", ["admin", "audit", "#general", "5"])).text).toContain("session.start");
    const sessions = (await run("root", ["admin", "sessions"])).text;
    expect(sessions).toContain("channel in #general");
    expect(sessions).toContain("thread in #general");
    expect((await run("root", ["admin", "memory"])).text).toContain("channel-general");
    const worker = (await h.core.store.activeSessions()).find((x) => x.kind === "thread")!;
    expect((await run("root", ["admin", "close", worker.id])).text).toContain("Closed");
    expect((await h.core.store.session(worker.id))!.status).toBe("closed");
    expect(h.chat.messages.filter((m) => /Claude spend|Audit log|Active sessions/.test(m.text))).toHaveLength(0);
  });
});

describe("setup problems", () => {
  const failing = (h: Harness, err: Error) => {
    h.runtime.createSession = async () => {
      throw err;
    };
  };
  const missingKey = () => new RuntimeError("The Anthropic API key is not set in the app settings.", 401, "configuration_error");

  it("tells the person when work can't start instead of going quiet", async () => {
    const h = make();
    failing(h, missingKey());
    const m = h.chat.say("GENERAL", "alice", `${BOT} summarize the week`);
    await h.send(m);
    const notice = h.chat.ephemerals.find((e) => e.userId === "U_ALICE")!;
    expect(notice.text).toContain("Claude isn't set up yet");
    expect(notice.threadId).toBe(m.id);
    expect(h.log.errors().some((e) => e.includes("could not hand the message"))).toBe(true);

    failing(h, new RuntimeError("overloaded", 529));
    await h.send(h.chat.say("DM_ALICE", "alice", "hello?"));
    expect(h.chat.ephemerals.at(-1)!.text).toContain("overloaded or unavailable");
    expect(h.chat.ephemerals.at(-1)!.threadId).toBeNull();
  });

  it("explains failures of /claude requests and the Ask Claude dialog", async () => {
    const h = make();
    failing(h, missingKey());
    const room = (await h.chat.room("GENERAL"))!;
    const problem = await h.core.router.slashRequest(room, actor(h, "alice"), null, "summarize this");
    expect(problem).toContain("Claude isn't set up yet");
    const m = h.chat.say("GENERAL", "bob", "Q3 numbers");
    const res = await h.core.interactions.viewSubmit({
      viewId: `ask_claude:GENERAL:${m.id}`,
      state: { request: { text: "summarize" } },
      user: actor(h, "alice"),
      triggerId: "t",
    });
    expect(res.kind).toBe("errors");
    expect(res.kind === "errors" ? res.errors.request : "").toContain("Claude isn't set up yet");
  });

  it("shows advanced configuration errors to admins in configure", async () => {
    const h = make({ advanced: '{"channels": {"#general": {"participaton": "auto"}}}' });
    const room = (await h.chat.room("GENERAL"))!;
    const run = async (username: string) => {
      await h.core.commands.run({ name: "configure", args: "" }, { room, author: actor(h, username), threadId: null, via: "slash" });
      return h.chat.ephemerals.at(-1)!.text;
    };
    expect(await run("root")).toContain("channels.#general.participaton is not a known setting");
    expect(await run("alice")).not.toContain("advanced configuration");
  });
});

describe("joining a channel", () => {
  it("introduces itself once", async () => {
    const h = make();
    h.chat.addRoom({ id: "NEW", type: "c", name: "new-room" });
    await h.core.router.onUserJoined("NEW", h.chat.bot.id);
    await h.core.router.onUserJoined("NEW", h.chat.bot.id);
    await h.core.router.onUserJoined("NEW", "U_ALICE");
    const intros = h.chat.inRoom("NEW");
    expect(intros).toHaveLength(1);
    expect(intros[0].text).toContain("Hi, I'm Claude");
    expect(intros[0].text).toContain("@claude.bot");
  });
});
