/**
 * Minimal Rocket.Chat REST client for the deploy and e2e scripts.
 * Auth: RC_USER_ID + RC_TOKEN (a personal access token) or RC_USER + RC_PASSWORD.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export class RcError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: any,
  ) {
    super(message);
  }
}

export class RcClient {
  constructor(
    readonly url: string,
    readonly userId: string,
    private readonly token: string,
  ) {}

  static async login(url: string, user: string, password: string): Promise<RcClient> {
    const res = await fetch(`${url}/api/v1/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user, password }),
    });
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok || !body.data) throw new RcError(`login as ${user} failed (${res.status}): ${JSON.stringify(body).slice(0, 300)}`, res.status, body);
    return new RcClient(url, body.data.userId, body.data.authToken);
  }

  /** Admin client from the environment. */
  static async fromEnv(): Promise<RcClient> {
    const url = (process.env.RC_URL || "").replace(/\/+$/, "");
    if (!url) throw new Error("Set RC_URL, e.g. RC_URL=https://chat.example.com");
    if (process.env.RC_USER_ID && process.env.RC_TOKEN) return new RcClient(url, process.env.RC_USER_ID, process.env.RC_TOKEN);
    if (process.env.RC_USER && process.env.RC_PASSWORD) return RcClient.login(url, process.env.RC_USER, process.env.RC_PASSWORD);
    throw new Error("Set RC_USER_ID and RC_TOKEN (a personal access token of an admin), or RC_USER and RC_PASSWORD.");
  }

  /** Call /api/... with a JSON body, a query (GET) or a multipart form. */
  async api<T = any>(method: "GET" | "POST" | "DELETE", path: string, body?: Record<string, unknown> | FormData): Promise<T> {
    const headers: Record<string, string> = { "X-User-Id": this.userId, "X-Auth-Token": this.token };
    let url = `${this.url}${path}`;
    let payload: string | FormData | undefined;
    if (body instanceof FormData) payload = body;
    else if (body && method === "GET") url += `?${new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)]))}`;
    else if (body) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await fetch(url, { method, headers, body: payload });
    const text = await res.text();
    let parsed: any = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // not JSON
    }
    if (!res.ok || (parsed && parsed.success === false)) {
      const err = parsed && (parsed.error || parsed.message) ? parsed.error || parsed.message : text.slice(0, 300);
      throw new RcError(`${method} ${path} failed (${res.status}): ${typeof err === "string" ? err : JSON.stringify(err)}`, res.status, parsed);
    }
    return parsed as T;
  }
}

export interface AppManifest {
  id: string;
  name: string;
  nameSlug: string;
  version: string;
  permissions: { name: string }[];
}

export function appManifest(): AppManifest {
  return JSON.parse(readFileSync(join(__dirname, "..", "app", "app.json"), "utf8"));
}

export function packagePath(m: AppManifest): string {
  return join(__dirname, "..", "app", "dist", `${m.nameSlug}_${m.version}.zip`);
}
