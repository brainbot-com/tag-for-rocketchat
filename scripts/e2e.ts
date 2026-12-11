/**
 * End-to-end test of the app on a real Rocket.Chat, with the app's fake agent runtime
 * (no Anthropic calls). Needs a workspace that allows private apps (Starter, Pro or
 * Enterprise license) and an admin account; use a test workspace, the script creates a
 * user and a channel and switches the app to the fake runtime while it runs.
 *
 *   RC_URL=http://localhost:3300 RC_USER=admin RC_PASSWORD=... npm run e2e
 *
 * Options: --skip-deploy (test the installed app as is).
 */
import { RcClient, RcError, appManifest } from "./rc-client";
import { deploy } from "./deploy";

const stamp = Date.now().toString(36);
const PASSWORD = process.env.E2E_PASSWORD || `E2e-${stamp}-pass!`;
const results: { name: string; ok: boolean; detail?: string }[] = [];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(what: string, fn: () => Promise<T | undefined | null | false>, timeoutMs = 45000): Promise<T> {
  const until = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < until) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      lastErr = err;
    }
    await sleep(750);
  }
  throw new Error(`timed out waiting for ${what}${lastErr ? ` (last error: ${String(lastErr)})` : ""}`);
}

async function step(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (err) {
    const detail = String((err as Error).message || err);
    results.push({ name, ok: false, detail });
    console.log(`FAIL  ${name}: ${detail}`);
  }
}

interface Msg {
  _id: string;
  msg: string;
  tmid?: string;
  u: { username: string };
  file?: { name: string };
  files?: { name: string }[];
  blocks?: { elements?: { actionId: string; value?: string }[]; blockId?: string }[];
}

async function ensureUser(admin: RcClient, username: string): Promise<void> {
  try {
    const info = await admin.api("GET", "/api/v1/users.info", { username });
    await admin.api("POST", "/api/v1/users.update", { userId: info.user._id, data: { password: PASSWORD } });
  } catch (err) {
    if (!(err instanceof RcError)) throw err;
    await admin.api("POST", "/api/v1/users.create", {
      username,
      name: username,
      email: `${username}@example.com`,
      password: PASSWORD,
      verified: true,
      joinDefaultChannels: false,
      requirePasswordChange: false,
      roles: ["user"],
    });
  }
}

async function main(): Promise<void> {
  const admin = await RcClient.fromEnv();
  const m = appManifest();
  const appId = m.id;

  if (!process.argv.includes("--skip-deploy")) await deploy(admin);

  // Fake runtime and a short intro while the test runs; restored at the end.
  const { settings } = await admin.api("GET", `/api/apps/${appId}/settings`);
  const wanted: Record<string, unknown> = { runtime: "fake", intro: "short", participation: "auto" };
  const restore: unknown[] = [];
  const changes: unknown[] = [];
  for (const id of Object.keys(wanted)) {
    if (!settings[id]) throw new Error(`app setting ${id} not found`);
    if (settings[id].value !== wanted[id]) {
      restore.push({ ...settings[id] });
      changes.push({ ...settings[id], value: wanted[id] });
    }
  }
  if (changes.length) await admin.api("POST", `/api/apps/${appId}/settings`, { settings: changes });

  try {
    const bot = (await admin.api("GET", "/api/v1/users.info", { username: `${m.nameSlug}.bot` })).user;
    const aliceName = `e2e-alice-${stamp}`;
    await ensureUser(admin, aliceName);
    const alice = await RcClient.login(admin.url, aliceName, PASSWORD);
    const channel = (await admin.api("POST", "/api/v1/channels.create", { name: `claude-e2e-${stamp}`, members: [aliceName] })).channel;
    const rid: string = channel._id;

    const threadOf = async (tmid: string): Promise<Msg[]> => (await alice.api("GET", "/api/v1/chat.getThreadMessages", { tmid, count: 100 })).messages;
    const topLevel = async (roomId: string, kind = "channels"): Promise<Msg[]> => (await alice.api("GET", `/api/v1/${kind}.history`, { roomId, count: 50 })).messages;
    const post = async (roomId: string, text: string, tmid?: string): Promise<Msg> =>
      (await alice.api("POST", "/api/v1/chat.postMessage", { roomId, text, ...(tmid ? { tmid } : {}) })).message;
    const fromBot = (list: Msg[], re: RegExp) => list.find((x) => x.u.username === bot.username && re.test(x.msg || ""));

    await step("health endpoint answers", async () => {
      const res = await fetch(`${admin.url}/api/apps/public/${appId}/health`);
      const body: any = await res.json();
      if (!body.ok || body.runtime !== "fake") throw new Error(JSON.stringify(body));
    });

    await step("introduces itself when added to a channel", async () => {
      await admin.api("POST", "/api/v1/channels.invite", { roomId: rid, userId: bot._id });
      await waitFor("intro", async () => fromBot(await topLevel(rid), /Hi, I'm/));
    });

    await step("answers a mention in a thread", async () => {
      const q = await post(rid, `@${bot.username} what is the deploy window?`);
      await waitFor("reply", async () => fromBot(await threadOf(q._id), /You said/));
    });

    await step("works a task with a checklist and attaches output files in the thread", async () => {
      const q = await post(rid, `@${bot.username} please investigate the checklist and write a report`);
      await waitFor("checklist", async () => fromBot(await threadOf(q._id), /Fake task/));
      await waitFor("done", async () => fromBot(await threadOf(q._id), /Done\. Last message/));
      await waitFor("report.md in the thread", async () =>
        (await threadOf(q._id)).find((x) => (x.file && x.file.name === "report.md") || (x.files || []).some((f) => f.name === "report.md")),
      );
      const stray = (await topLevel(rid)).find((x) => !x.tmid && x.file && x.file.name === "report.md");
      if (stray) throw new Error("a top-level copy of report.md was left in the channel");
    });

    await step("asks for approval and continues after the Approve button", async () => {
      const q = await post(rid, `@${bot.username} please investigate, this needs approval`);
      const ask = await waitFor("approval request", async () => fromBot(await threadOf(q._id), /wants to use/));
      const block = (ask.blocks || []).find((b) => (b.elements || []).some((e) => e.actionId === "approve"));
      if (!block) throw new Error("approval message has no buttons");
      const button = block.elements!.find((e) => e.actionId === "approve")!;
      await alice.api("POST", `/api/apps/ui.interaction/${appId}`, {
        type: "blockAction",
        actionId: "approve",
        triggerId: `e2e-${stamp}`,
        mid: ask._id,
        rid,
        payload: { blockId: block.blockId, value: button.value },
        container: { type: "message", id: ask._id },
      });
      await waitFor("approval result", async () => fromBot(await threadOf(q._id), /Approval result: allow/));
    });

    await step("/claude <request> starts work under an anchor message", async () => {
      await alice.api("POST", "/api/v1/commands.run", { command: "claude", params: "summarize this channel", roomId: rid, triggerId: `e2e-${stamp}-2` });
      const anchor = await waitFor("anchor", async () => fromBot(await topLevel(rid), /asked .*: summarize this channel/));
      await waitFor("thread reply", async () => fromBot(await threadOf(anchor._id), /Done\./));
    });

    let dmId = "";
    await step("answers direct messages", async () => {
      dmId = (await alice.api("POST", "/api/v1/im.create", { username: bot.username })).room._id;
      await post(dmId, "hello there");
      await waitFor("DM reply", async () => fromBot(await topLevel(dmId, "im"), /Last message: @.*hello there/));
    });

    await step("runs a webhook trigger", async () => {
      await post(dmId, "please create a webhook");
      const reply = await waitFor("webhook created", async () => fromBot(await topLevel(dmId, "im"), /Created webhook trigger/));
      const id = /routines\/(\w+)/.exec(reply.msg)![1];
      const secret = /X-Routine-Secret: (\S+)/.exec(reply.msg)![1];
      const bad = await fetch(`${admin.url}/api/apps/public/${appId}/routines/${id}`, { method: "POST", headers: { "x-routine-secret": "wrong" }, body: "{}" });
      if (bad.status !== 401) throw new Error(`wrong secret answered ${bad.status}`);
      const ok = await fetch(`${admin.url}/api/apps/public/${appId}/routines/${id}`, {
        method: "POST",
        headers: { "x-routine-secret": secret, "content-type": "application/json" },
        body: JSON.stringify({ build: "red" }),
      });
      if (ok.status !== 202) throw new Error(`webhook answered ${ok.status}: ${await ok.text()}`);
      const anchor = await waitFor("webhook anchor", async () => fromBot(await topLevel(dmId, "im"), /Webhook trigger: \*Fake webhook\*/));
      await waitFor("webhook run", async () => fromBot(await threadOf(anchor._id), /Done\./));
    });
  } finally {
    if (restore.length) await admin.api("POST", `/api/apps/${appId}/settings`, { settings: restore }).catch(() => undefined);
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exit(1);
}

main().catch((err) => {
  console.error(String((err as Error).message || err));
  process.exit(1);
});
