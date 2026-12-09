/**
 * End-to-end test against a real Rocket.Chat, with the fake agent runtime (no model calls).
 *
 *   docker compose -f e2e/docker-compose.yml -p tag-e2e up -d
 *   npm run build && npm run e2e
 *
 * Env: RC_URL (default http://localhost:3300), RC_ADMIN_USER / RC_ADMIN_PASS (match the compose file).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync, createWriteStream, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { RocketChatRest, RocketChatError } from "../src/rocketchat/rest.js";
import type { RcMessage } from "../src/rocketchat/types.js";

const RC = process.env.RC_URL ?? "http://localhost:3300";
const ADMIN = { user: process.env.RC_ADMIN_USER ?? "e2eadmin", pass: process.env.RC_ADMIN_PASS ?? "e2e-Admin-pass-1" };
const HTTP_PORT = 18080;
const ADMIN_TOKEN = "e2e-admin-token";
const PASSWORD = "e2e-User-pass-1";
const stamp = Date.now().toString(36);

const results: { name: string; ok: boolean; detail?: string }[] = [];

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

async function waitFor<T>(what: string, fn: () => Promise<T | undefined | null | false>, timeoutMs = 30_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < until) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      lastErr = err;
    }
    await sleep(400);
  }
  throw new Error(`timed out waiting for ${what}${lastErr ? ` (last error: ${String(lastErr)})` : ""}`);
}

async function step(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (err) {
    results.push({ name, ok: false, detail: String((err as Error).message ?? err) });
    console.log(`FAIL  ${name}: ${String((err as Error).message ?? err)}`);
  }
}

async function ensureUser(admin: RocketChatRest, username: string, roles: string[]): Promise<string> {
  try {
    const res = await admin.request<{ user: { _id: string } }>("POST", "users.create", {
      body: {
        username,
        name: username === "claude" ? "Claude" : username[0].toUpperCase() + username.slice(1),
        email: `${username}-${stamp}@example.com`,
        password: PASSWORD,
        roles,
        verified: true,
        joinDefaultChannels: false,
        requirePasswordChange: false,
        sendWelcomeEmail: false,
      },
    });
    return res.user._id;
  } catch (err) {
    if (!(err instanceof RocketChatError)) throw err;
    const u = await admin.userInfo({ username });
    if (!u) throw err;
    await admin.request("POST", "users.update", { body: { userId: u._id, data: { password: PASSWORD, roles, requirePasswordChange: false } } });
    return u._id;
  }
}

async function http(path: string, init: RequestInit = {}): Promise<{ status: number; json: any }> {
  const res = await fetch(`http://localhost:${HTTP_PORT}${path}`, init);
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

const threadHas = (rest: RocketChatRest, tmid: string, pred: (m: RcMessage) => boolean) => async () =>
  (await rest.threadMessages(tmid, 100)).find((m) => m.u.username === "claude" && pred(m));

async function main(): Promise<void> {
  console.log(`Rocket.Chat at ${RC}`);
  const info = await waitFor("Rocket.Chat to answer /api/info", async () => {
    const r = await fetch(`${RC}/api/info`);
    return r.ok ? ((await r.json()) as { version?: string }) : undefined;
  }, 300_000);
  console.log(`Rocket.Chat version ${info.version}`);

  const admin = new RocketChatRest(RC, { username: ADMIN.user, password: ADMIN.pass });
  await waitFor("admin login", () => admin.login().then(() => true), 120_000);
  await ensureUser(admin, "claude", ["bot"]);
  const aliceId = await ensureUser(admin, "alice", ["user"]);
  await ensureUser(admin, "bob", ["user"]);
  const channelName = `e2e-${stamp}`;
  const created = await admin.request<{ channel: { _id: string } }>("POST", "channels.create", { body: { name: channelName, members: ["alice", "bob"] } });
  const rid = created.channel._id;
  console.log(`channel #${channelName} (${rid}), alice ${aliceId}`);

  const alice = new RocketChatRest(RC, { username: "alice", password: PASSWORD });
  const bob = new RocketChatRest(RC, { username: "bob", password: PASSWORD });
  await alice.login();
  await bob.login();

  // Bridge config: fake runtime, a model without mid-session system messages so notes show up as turns.
  const dir = mkdtempSync(join(tmpdir(), "tag-e2e-"));
  const configPath = join(dir, "config.yaml");
  writeFileSync(
    configPath,
    stringify({
      rocketchat: { url: RC, username: "claude", password: PASSWORD },
      runtime: "fake",
      anthropic: { defaultModel: "claude-opus-4-6", stateFile: join(dir, "anthropic.json") },
      storage: { path: join(dir, "tag.db") },
      http: { port: HTTP_PORT, publicUrl: `http://localhost:${HTTP_PORT}`, adminToken: ADMIN_TOKEN },
      sessions: { streamIdleCloseSeconds: 5 },
      ambient: { debounceSeconds: 1 },
      intro: "detailed",
    }),
  );
  const logPath = process.env.E2E_LOG ?? join(dir, "bridge.log");
  const logFile = createWriteStream(logPath);
  const bridge: ChildProcess = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "dist/index.js"], {
    env: { ...process.env, CONFIG_PATH: configPath, LOG_LEVEL: "debug" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  bridge.stdout!.pipe(logFile);
  bridge.stderr!.pipe(logFile);
  console.log(`bridge log: ${logPath}`);

  try {
    await waitFor("bridge health", async () => (await http("/healthz")).json?.rocketchat === true, 60_000);

    await step("intro when added to a channel", async () => {
      await admin.request("POST", "channels.invite", { body: { roomId: rid, username: "claude" } });
      await waitFor("intro", async () => (await alice.history({ _id: rid, t: "c" }, { count: 20 })).find((m) => m.u.username === "claude" && m.msg.includes("Hi, I'm Claude")));
    });

    let quick: RcMessage;
    await step("mention gets 👀 and a threaded answer from the channel session", async () => {
      quick = await alice.sendMessage(rid, "@claude what is the deploy window?");
      await waitFor("thread reply", threadHas(alice, quick._id, (m) => m.msg.includes("You said")));
      const m = await alice.getMessage(quick._id);
      if (!m?.reactions?.[":eyes:"]) throw new Error("no :eyes: reaction");
    });

    let task!: RcMessage;
    await step("task starts a working session with a live checklist and footer", async () => {
      task = await alice.sendMessage(rid, "@claude please investigate the checklist issue");
      await waitFor("checklist", threadHas(alice, task._id, (m) => m.msg.includes("*Fake task*") && m.msg.includes(":white_check_mark: Done: Do the work") && !m.msg.includes("working…")));
      await waitFor("final reply with footer", threadHas(alice, task._id, (m) => m.msg.includes("Done. Last message") && m.msg.includes("`!help`")));
    });

    await step("anyone can steer by replying in the thread", async () => {
      await bob.sendMessage(rid, "also check the logs", { tmid: task._id });
      await waitFor("steered reply", threadHas(alice, task._id, (m) => m.msg.includes("Last message: @bob: also check the logs")));
    });

    await step("!help in a working thread without a mention", async () => {
      await alice.sendMessage(rid, "!help", { tmid: task._id });
      await waitFor("help", threadHas(alice, task._id, (m) => m.msg.includes("*Commands*")));
    });

    await step("!status arrives as a DM", async () => {
      await alice.sendMessage(rid, "@claude !status");
      const dm = await alice.directRoom("claude");
      await waitFor("status DM", async () => (await alice.history({ _id: dm, t: "d" }, { count: 10 })).find((m) => m.msg.includes(`Claude status for #${channelName}`)));
    });

    await step("tool approval with buttons, approved from the channel", async () => {
      await alice.sendMessage(rid, "@claude this needs approval", { tmid: task._id });
      const ask = await waitFor("approval request", threadHas(alice, task._id, (m) => m.msg.includes("wants to use *bash*")));
      if (!ask.attachments?.[0]?.actions?.length) throw new Error("approval message has no buttons");
      const id = /!approve (\w+)/.exec(ask.msg)![1];
      await bob.sendMessage(rid, `@claude !approve ${id}`);
      await waitFor("approved result", threadHas(alice, task._id, (m) => m.msg.includes("Approval result: allow")));
      await waitFor("approval message updated", async () => (await alice.getMessage(ask._id))?.msg.includes("Approved by @bob"));
    });

    await step("files people upload reach the session", async () => {
      await alice.upload(rid, { data: Buffer.from("col_a,col_b\n1,2\n"), filename: "data.csv", mime: "text/csv" }, { msg: "here is the data", tmid: task._id });
      await waitFor("upload acknowledged", threadHas(alice, task._id, (m) => /mounted at \/mnt\/session\/uploads\/\S*data\.csv/.test(m.msg)));
    });

    await step("files the agent writes are attached to the thread", async () => {
      await alice.sendMessage(rid, "please write a report", { tmid: task._id });
      await waitFor("report.md upload", threadHas(alice, task._id, (m) => [m.file, ...(m.files ?? [])].some((f) => f?.name === "report.md")));
    });

    await step("edits reach the session as notes", async () => {
      const m = await alice.sendMessage(rid, "the error code is 500", { tmid: task._id });
      await waitFor("reply to original", threadHas(alice, task._id, (r) => r.msg.includes("the error code is 500")));
      await alice.updateMessage(rid, m._id, "the error code is 502");
      await waitFor("note about the edit", threadHas(alice, task._id, (r) => r.msg.includes("edited their message") && r.msg.includes("502")));
    });

    await step("stop reaction reaches the bridge", async () => {
      const mine = (await alice.threadMessages(task._id, 100)).filter((m) => m.u.username === "claude").at(-1)!;
      await alice.react(mine._id, ":octagonal_sign:");
      await waitFor("stop audit entry", async () => {
        const r = await http("/admin/audit?limit=50", { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
        return Array.isArray(r.json) && r.json.some((e: any) => e.action === "stop.reaction" && e.actor === "alice");
      });
    });

    await step("direct message conversation", async () => {
      const dm = await alice.directRoom("claude");
      await alice.sendMessage(dm, "hello there");
      await waitFor("DM reply", async () => (await alice.history({ _id: dm, t: "d" }, { count: 10 })).find((m) => m.u.username === "claude" && !m.tmid && m.msg.includes("Last message: @alice: hello there")));
    });

    await step("tagging Claude inside someone else's thread brings the thread as context", async () => {
      const root = await bob.sendMessage(rid, "nightly job failed again");
      await bob.sendMessage(rid, "log says OOM", { tmid: root._id });
      await alice.sendMessage(rid, "@claude can you look?", { tmid: root._id });
      await waitFor("thread joined", threadHas(alice, root._id, (m) => m.msg.includes("Last message: @alice: @claude can you look?")));
    });

    await step("admin API lists sessions and usage; webhook rejects unknown ids", async () => {
      const auth = { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } };
      const sessions = await http("/admin/sessions", auth);
      if (!Array.isArray(sessions.json) || !sessions.json.some((s: any) => s.threadId === task._id)) throw new Error("task session not listed");
      if ((await http("/admin/usage", auth)).status !== 200) throw new Error("usage failed");
      if ((await http("/admin/sessions")).status !== 401) throw new Error("admin API without token was not refused");
      if ((await http("/hooks/routines/nope", { method: "POST", body: "{}" })).status !== 404) throw new Error("unknown webhook not 404");
    });

    await step("deleting the thread root closes its session", async () => {
      await alice.deleteMessage(rid, task._id);
      await waitFor("session closed", async () => {
        const r = await http("/admin/sessions", { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
        return Array.isArray(r.json) && !r.json.some((s: any) => s.threadId === task._id);
      });
    });
  } finally {
    bridge.kill("SIGTERM");
    await sleep(500);
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed against Rocket.Chat ${info.version}`);
  if (failed.length) {
    console.log("\nLast bridge log lines:\n" + readFileSync(logPath, "utf8").split("\n").slice(-40).join("\n"));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
