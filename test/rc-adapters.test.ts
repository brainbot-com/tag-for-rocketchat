import { describe, expect, it } from "vitest";
import type { IHttp, IHttpRequest, IHttpResponse, IPersistence, IPersistenceRead } from "@rocket.chat/apps-engine/definition/accessors";
import type { RocketChatAssociationRecord } from "@rocket.chat/apps-engine/definition/metadata";
import type { IMessage } from "@rocket.chat/apps-engine/definition/messages";
import type { IRoom } from "@rocket.chat/apps-engine/definition/rooms";
import { RcKV } from "../app/src/rc/kv";
import { RcHttp } from "../app/src/rc/http";
import { fromMessage, fromRawMessage, fromRoom } from "../app/src/rc/convert";
import { withAppId } from "../app/src/rc/chat";
import { Store } from "../app/src/store";

/** The server side of Apps-Engine persistence (AppPersistenceBridge + the persistence model). */
class ServerPersistence {
  rows: { keys: string[]; data: unknown }[] = [];
  private k = (a: RocketChatAssociationRecord) => `${a.getModel()}:${a.getID()}`;

  reader(): IPersistenceRead {
    return {
      read: async () => undefined,
      // { associations: { $all: [a] } }
      readByAssociation: async (a: RocketChatAssociationRecord) => this.rows.filter((r) => r.keys.includes(this.k(a))).map((r) => r.data),
      readByAssociations: async (as: RocketChatAssociationRecord[]) =>
        this.rows.filter((r) => as.every((a) => r.keys.includes(this.k(a)))).map((r) => r.data),
    } as unknown as IPersistenceRead;
  }

  writer(): IPersistence {
    return {
      // { appId, associations: [...] } matches the exact array, then $set data, upsert.
      updateByAssociations: async (as: RocketChatAssociationRecord[], data: unknown, upsert = false) => {
        const keys = as.map(this.k);
        const row = this.rows.find((r) => r.keys.length === keys.length && r.keys.every((x, i) => x === keys[i]));
        if (row) row.data = JSON.parse(JSON.stringify(data));
        else if (upsert) this.rows.push({ keys, data: JSON.parse(JSON.stringify(data)) });
        return "id";
      },
      removeByAssociation: async (a: RocketChatAssociationRecord) => {
        const out = this.rows.filter((r) => r.keys.includes(this.k(a))).map((r) => r.data);
        this.rows = this.rows.filter((r) => !r.keys.includes(this.k(a)));
        return out;
      },
    } as unknown as IPersistence;
  }
}

describe("RcKV", () => {
  it("stores, lists by tag and deletes", async () => {
    const p = new ServerPersistence();
    const kv = new RcKV(p.reader(), p.writer());
    await kv.put("a", { n: 1 }, ["t1", "t2", "t1"]);
    await kv.put("b", { n: 2 }, ["t1"]);
    await kv.put("a", { n: 3 }, ["t1", "t2"]);
    expect(p.rows).toHaveLength(2);
    expect(await kv.get("a")).toEqual({ n: 3 });
    expect(await kv.list("t1")).toEqual([{ n: 3 }, { n: 2 }]);
    expect(await kv.list("t2")).toEqual([{ n: 3 }]);
    await kv.del("a");
    expect(await kv.get("a")).toBeUndefined();
    expect(await kv.list("t2")).toEqual([]);
    await kv.delTag("t1");
    expect(p.rows).toHaveLength(0);
  });

  it("keeps the Store's records consistent across updates", async () => {
    const p = new ServerPersistence();
    const store = new Store(new RcKV(p.reader(), p.writer()));
    await store.insertSession({
      id: "s1",
      key: "th:R:1",
      kind: "thread",
      profile: "worker",
      roomId: "R",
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
    await store.patchSession("s1", { title: "x" });
    await store.touchSession("s1");
    await store.recordSessionCost("s1", 10);
    await store.closeSession("s1");
    expect((await store.session("s1"))!.status).toBe("closed");
    expect(await store.activeSession("th:R:1")).toBeUndefined();
    expect(p.rows.filter((r) => r.keys.includes("misc:k:s:s1"))).toHaveLength(1);
  });
});

describe("RcHttp", () => {
  const recorder = (res: Partial<IHttpResponse> = {}) => {
    const calls: { method: string; url: string; opts: IHttpRequest }[] = [];
    const respond = (method: string) => async (url: string, opts?: IHttpRequest) => {
      calls.push({ method, url, opts: opts! });
      return { url, method, statusCode: 200, headers: { "Content-Type": "application/json" }, content: '{"ok":true}', ...res } as IHttpResponse;
    };
    const http = { get: respond("get"), post: respond("post"), put: respond("put"), del: respond("del"), patch: respond("patch") } as unknown as IHttp;
    return { http, calls };
  };

  it("sends JSON as content with a content type", async () => {
    const { http, calls } = recorder();
    const res = await new RcHttp(http).request("POST", "https://api.example.com/v1/x", { headers: { "X-Api-Key": "k" }, json: { a: 1 } });
    expect(calls[0].opts.content).toBe('{"a":1}');
    expect(calls[0].opts.headers).toEqual({ "x-api-key": "k", "content-type": "application/json" });
    expect(res).toEqual({ status: 200, headers: { "content-type": "application/json" }, text: '{"ok":true}' });
  });

  it("gives body-less POSTs an empty JSON body so the server doesn't send a form", async () => {
    const { http, calls } = recorder();
    await new RcHttp(http).request("POST", "https://api.example.com/v1/archive");
    expect(calls[0].opts.content).toBe("{}");
  });

  it("maps query to params and skips empty values", async () => {
    const { http, calls } = recorder();
    await new RcHttp(http).request("GET", "https://api.example.com/v1/events", { query: { limit: 100, page: undefined, order: "" } });
    expect(calls[0].method).toBe("get");
    expect(calls[0].opts.params).toEqual({ limit: "100" });
    expect(calls[0].opts.content).toBeUndefined();
  });

  it("returns binary bodies as buffers", async () => {
    const { http, calls } = recorder({ content: Buffer.from([1, 2, 3]) as unknown as string });
    const res = await new RcHttp(http).request("GET", "https://api.example.com/file", { binary: true });
    expect(calls[0].opts.encoding).toBeNull();
    expect(res.data).toEqual(Buffer.from([1, 2, 3]));
  });

  it("passes buffers through as content", async () => {
    const { http, calls } = recorder();
    const body = Buffer.from("multipart");
    await new RcHttp(http).request("POST", "https://api.example.com/v1/files", { body, headers: { "content-type": "multipart/form-data; boundary=x" } });
    expect(calls[0].opts.content).toBe(body);
    expect(calls[0].opts.headers!["content-type"]).toBe("multipart/form-data; boundary=x");
  });
});

describe("conversion", () => {
  it("reads event messages, including unmapped Rocket.Chat fields", () => {
    const m = fromMessage({
      id: "m1",
      room: { id: "R" },
      sender: { id: "u1", username: "alice", name: "Alice", type: "user" },
      text: "hello",
      createdAt: new Date("2026-01-01T00:00:00Z"),
      threadId: "T",
      file: { _id: "f1", name: "a.png", type: "image/png" },
      attachments: [{ description: "a chart" }],
      reactions: { ":eyes:": { usernames: ["bob"] } },
      _unmappedProperties_: { t: "rm", tcount: 3 },
    } as unknown as IMessage);
    expect(m).toMatchObject({
      id: "m1",
      roomId: "R",
      threadId: "T",
      type: "rm",
      threadCount: 3,
      isBot: false,
      attachmentText: "a chart",
      reactions: { ":eyes:": ["bob"] },
      files: [{ id: "f1", name: "a.png", type: "image/png" }],
    });
    expect(fromMessage({ id: "m2", room: { id: "R" }, sender: { id: "b", username: "ci", type: "bot" } } as unknown as IMessage).isBot).toBe(true);
  });

  it("reads raw history messages", () => {
    const m = fromRawMessage({
      id: "m1",
      roomId: "R",
      sender: { _id: "u1", username: "alice" },
      text: "hi",
      createdAt: "2026-01-01T00:00:00.000Z",
      threadMsgCount: 2,
    } as never);
    expect(m.author).toEqual({ id: "u1", username: "alice", name: undefined });
    expect(m.ts.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    expect(m.threadCount).toBe(2);
  });

  it("labels rooms", () => {
    const r = (o: Partial<IRoom>) => fromRoom({ id: "R", ...o } as IRoom, "claude.bot");
    expect(r({ type: "c" as never, slugifiedName: "general" })).toMatchObject({ label: "#general", name: "general", isGroupDm: false });
    expect(r({ type: "d" as never, usernames: ["claude.bot", "alice"] })).toMatchObject({ label: "DM with @alice", isGroupDm: false, usernames: ["alice"] });
    expect(r({ type: "d" as never, usernames: ["alice", "claude.bot", "bob"] })).toMatchObject({ label: "group DM with @alice, @bob", isGroupDm: true });
    expect(r({ type: "l" as never }).label).toBe("livechat room R");
  });
});

describe("UIKit blocks", () => {
  it("adds the app ID to blocks and their interactive elements", () => {
    const blocks = withAppId(
      [
        { type: "actions", elements: [{ type: "button", actionId: "approve" }] },
        { type: "section", text: { type: "mrkdwn", text: "x" }, accessory: { type: "static_select", actionId: "p" } },
        { type: "input", blockId: "request", element: { type: "plain_text_input", actionId: "text" } },
      ],
      "APP",
    ) as any[];
    expect(blocks[0]).toMatchObject({ appId: "APP", blockId: "b0", elements: [{ appId: "APP" }] });
    expect(blocks[1].accessory.appId).toBe("APP");
    expect(blocks[1].text.appId).toBeUndefined();
    expect(blocks[2]).toMatchObject({ blockId: "request", element: { appId: "APP" } });
  });
});
