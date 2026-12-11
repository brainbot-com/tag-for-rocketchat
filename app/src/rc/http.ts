import type { IHttp, IHttpRequest } from "@rocket.chat/apps-engine/definition/accessors";
import type { HttpClient, HttpRequest, HttpResponse } from "../ports";

/** HttpClient over the Apps-Engine HTTP accessor (the Rocket.Chat server makes the request). */
export class RcHttp implements HttpClient {
  constructor(private readonly http: IHttp) {}

  async request(method: "GET" | "POST" | "DELETE" | "PATCH", url: string, req: HttpRequest = {}): Promise<HttpResponse> {
    const headers: { [k: string]: string } = {};
    for (const k of Object.keys(req.headers || {})) headers[k.toLowerCase()] = (req.headers as { [k: string]: string })[k];
    const opts: IHttpRequest = { headers, timeout: req.timeoutMs || 60000 };
    if (req.json !== undefined) {
      opts.content = JSON.stringify(req.json);
      if (!headers["content-type"]) headers["content-type"] = "application/json";
    } else if (req.body) {
      // Buffers travel to the server as binary.
      opts.content = req.body as unknown as string;
    } else if (method === "POST" || method === "PATCH") {
      // Without content the server would send the (empty) params as a form body.
      opts.content = "{}";
      if (!headers["content-type"]) headers["content-type"] = "application/json";
    }
    if (req.query) {
      const params: { [k: string]: string } = {};
      for (const k of Object.keys(req.query)) {
        const v = req.query[k];
        if (v !== undefined && v !== "") params[k] = String(v);
      }
      opts.params = params;
    }
    if (req.binary) opts.encoding = null;
    const res =
      method === "GET"
        ? await this.http.get(url, opts)
        : method === "POST"
          ? await this.http.post(url, opts)
          : method === "PATCH"
            ? await this.http.patch(url, opts)
            : await this.http.del(url, opts);
    const outHeaders: { [k: string]: string } = {};
    for (const k of Object.keys(res.headers || {})) outHeaders[k.toLowerCase()] = String((res.headers as { [k: string]: string })[k]);
    if (req.binary) {
      const raw = res.content as unknown;
      const data = Buffer.isBuffer(raw) ? raw : raw instanceof Uint8Array ? Buffer.from(raw) : Buffer.from(String(raw || ""), "binary");
      return { status: res.statusCode, headers: outHeaders, text: res.statusCode >= 400 ? data.toString("utf8") : "", data };
    }
    return { status: res.statusCode, headers: outHeaders, text: typeof res.content === "string" ? res.content : res.content == null ? "" : String(res.content) };
  }
}
