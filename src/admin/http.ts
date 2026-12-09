import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import type { Core } from "../core/context.js";
import { log } from "../log.js";

const MAX_BODY = 256 * 1024;

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = typeof body === "string" ? body : JSON.stringify(body, null, 2);
  res.writeHead(status, { "content-type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json" });
  res.end(text);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function bearerOk(req: IncomingMessage, token: string | undefined): boolean {
  if (!token) return false;
  const got = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
}

/**
 * Small HTTP surface:
 *   GET  /healthz                       liveness
 *   POST /hooks/routines/:id            webhook triggers (X-Routine-Secret header or ?secret=)
 *   /admin/*                            admin API, Bearer http.adminToken (disabled without a token)
 */
export function startHttp(core: Core, health: () => Record<string, unknown>): Server {
  const { config, store } = core;
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const parts = url.pathname.split("/").filter(Boolean);
      const method = req.method ?? "GET";

      if (url.pathname === "/healthz") return send(res, 200, { ok: true, ...health() });

      if (parts[0] === "hooks" && parts[1] === "routines" && parts[2] && method === "POST") {
        const secret = (req.headers["x-routine-secret"] as string | undefined) ?? url.searchParams.get("secret") ?? undefined;
        const body = await readBody(req);
        const result = await core.routines.runWebhook(parts[2], secret, body);
        return send(res, result.status, { message: result.message });
      }

      if (parts[0] !== "admin") return send(res, 404, { error: "not found" });
      if (!config.http.adminToken) return send(res, 404, { error: "admin API disabled (set http.adminToken)" });
      if (!bearerOk(req, config.http.adminToken)) return send(res, 401, { error: "unauthorized" });

      const [, resource, id, action] = parts;
      if (resource === "audit" && method === "GET") {
        return send(
          res,
          200,
          store.auditLog({
            roomId: url.searchParams.get("room") ?? undefined,
            limit: Number(url.searchParams.get("limit") ?? 100),
            before: url.searchParams.has("before") ? Number(url.searchParams.get("before")) : undefined,
          }),
        );
      }
      if (resource === "usage" && method === "GET") {
        const month = url.searchParams.get("month") ?? undefined;
        const rooms = await Promise.all(
          store.spendByRoom(month).map(async (r) => ({ ...r, room: (await core.chat.room(r.roomId).catch(() => undefined))?.label ?? r.roomId, usd: r.cents / 100 })),
        );
        const total = rooms.reduce((a, r) => a + r.cents, 0);
        return send(res, 200, { month: month ?? "current", totalUsd: total / 100, limitUsd: config.spend.monthlyLimitUsd ?? null, rooms });
      }
      if (resource === "sessions" && method === "GET" && !id) {
        const list = url.searchParams.get("active") === "0" ? store.sessionsInRoom(url.searchParams.get("room") ?? "", 100) : store.activeSessions();
        return send(res, 200, list.map((s) => ({ ...s, trace: core.runtime.traceUrl(s.id), running: core.sessions.existingPump(s.id)?.running ?? false })));
      }
      if (resource === "sessions" && id && action === "stop" && method === "POST") {
        const s = store.session(id);
        if (!s) return send(res, 404, { error: "no such session" });
        return send(res, 200, { stopped: await core.sessions.stop(s, "admin") });
      }
      if (resource === "sessions" && id && action === "close" && method === "POST") {
        const s = store.session(id);
        if (!s) return send(res, 404, { error: "no such session" });
        await core.sessions.close(s, "closed by admin", { archive: true });
        return send(res, 200, { closed: true });
      }
      if (resource === "routines" && !id && method === "GET") {
        return send(res, 200, store.allRoutines().map(({ secret: _s, ...r }) => r));
      }
      if (resource === "routines" && id && (method === "PATCH" || method === "POST")) {
        const patch = JSON.parse((await readBody(req)) || "{}");
        const r = core.routines.update(id, patch);
        store.audit({ roomId: r.roomId, actor: "admin", action: "routine.update", detail: { id, patch } });
        const { secret: _s, ...rest } = r;
        return send(res, 200, rest);
      }
      if (resource === "routines" && id && method === "DELETE") {
        const r = store.routine(id);
        if (!r) return send(res, 404, { error: "no such routine" });
        core.routines.remove(id);
        store.audit({ roomId: r.roomId, actor: "admin", action: "routine.delete", detail: { id } });
        return send(res, 200, { deleted: true });
      }
      if (resource === "memory" && method === "GET" && !id) return send(res, 200, store.memoryStores());
      if (resource === "memory" && method === "GET" && id) return send(res, 200, await core.runtime.listMemories(id));
      if (resource === "approvals" && method === "GET") return send(res, 200, store.pendingApprovals());
      return send(res, 404, { error: "not found" });
    } catch (err) {
      const status = (err as { status?: number }).status ?? 500;
      log.warn("http error", { url: req.url, err: String(err) });
      return send(res, status, { error: String((err as Error).message ?? err) });
    }
  });
  server.listen(config.http.port, () => log.info("http listening", { port: config.http.port }));
  return server;
}
