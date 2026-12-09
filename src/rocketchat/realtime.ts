import { EventEmitter } from "node:events";
import WebSocket from "ws";
import { log } from "../log.js";
import { normalizeEjson, type RcMessage, type RcSubscription } from "./types.js";

/**
 * Minimal DDP client for Rocket.Chat's realtime API.
 *
 * Emits:
 *  - "message" (RcMessage): new and updated messages in every room the bot belongs to
 *  - "subscription" (action, RcSubscription): bot added to / removed from a room
 *  - "deleted" ({ rid, _id }): a message was deleted in a watched room
 *  - "ready": connected, logged in and subscribed (also after reconnects)
 */
export class RocketChatRealtime extends EventEmitter {
  private ws?: WebSocket;
  private nextId = 1;
  private pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private watchedRooms = new Set<string>();
  private closed = false;
  private backoffMs = 1000;
  private pingTimer?: NodeJS.Timeout;
  private lastSeen = Date.now();

  constructor(
    private readonly baseUrl: string,
    private readonly userId: string,
    private readonly authToken: string,
  ) {
    super();
  }

  private get wsUrl(): string {
    return this.baseUrl.replace(/^http/, "ws").replace(/\/+$/, "") + "/websocket";
  }

  start(): void {
    this.closed = false;
    this.open();
  }

  stop(): void {
    this.closed = true;
    clearInterval(this.pingTimer);
    this.ws?.close();
  }

  /** Watch a room for deletions (new rooms are watched automatically on subscription events). */
  watchRoom(rid: string): void {
    if (this.watchedRooms.has(rid)) return;
    this.watchedRooms.add(rid);
    if (this.ws?.readyState === WebSocket.OPEN) this.subscribeRoom(rid);
  }

  private open(): void {
    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;
    ws.on("open", () => {
      this.lastSeen = Date.now();
      this.send({ msg: "connect", version: "1", support: ["1", "pre2", "pre1"] });
    });
    ws.on("message", (data) => this.onFrame(String(data)));
    ws.on("close", () => this.onClose());
    ws.on("error", (err) => log.warn("realtime socket error", err));
  }

  private onClose(): void {
    clearInterval(this.pingTimer);
    for (const p of this.pending.values()) p.reject(new Error("socket closed"));
    this.pending.clear();
    this.emit("disconnected");
    if (this.closed) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, 30_000);
    log.warn(`realtime disconnected; reconnecting in ${delay}ms`);
    setTimeout(() => this.open(), delay);
  }

  private send(frame: unknown): void {
    this.ws?.send(JSON.stringify(frame));
  }

  call<T = unknown>(method: string, ...params: unknown[]): Promise<T> {
    const id = String(this.nextId++);
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ msg: "method", method, id, params });
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`DDP method ${method} timed out`));
      }, 30_000);
    });
  }

  private subscribe(name: string, params: unknown[]): void {
    this.send({ msg: "sub", id: `sub-${this.nextId++}`, name, params });
  }

  private subscribeRoom(rid: string): void {
    this.subscribe("stream-notify-room", [`${rid}/deleteMessage`, false]);
  }

  /** Show "<bot> is typing…" in a room or thread for a few seconds. */
  async typing(rid: string, username: string, tmid?: string, active = true): Promise<void> {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    try {
      await this.call("stream-notify-room", `${rid}/user-activity`, username, active ? ["user-typing"] : [], tmid ? { tmid } : {});
    } catch (err) {
      log.debug("typing indicator failed", err);
    }
  }

  private async onConnected(): Promise<void> {
    try {
      await this.call("login", { resume: this.authToken });
      this.subscribe("stream-room-messages", ["__my_messages__", false]);
      this.subscribe("stream-notify-user", [`${this.userId}/subscriptions-changed`, false]);
      for (const rid of this.watchedRooms) this.subscribeRoom(rid);
      this.backoffMs = 1000;
      clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (Date.now() - this.lastSeen > 90_000) {
          log.warn("realtime connection silent for 90s; reconnecting");
          this.ws?.terminate();
          return;
        }
        this.send({ msg: "ping" });
      }, 25_000);
      this.emit("ready");
    } catch (err) {
      log.error("realtime login failed", err);
      this.ws?.close();
    }
  }

  private onFrame(raw: string): void {
    this.lastSeen = Date.now();
    let frame: any;
    try {
      frame = JSON.parse(raw);
    } catch {
      return;
    }
    switch (frame.msg) {
      case "connected":
        void this.onConnected();
        return;
      case "ping":
        this.send(frame.id ? { msg: "pong", id: frame.id } : { msg: "pong" });
        return;
      case "result": {
        const p = this.pending.get(frame.id);
        if (!p) return;
        this.pending.delete(frame.id);
        if (frame.error) p.reject(new Error(frame.error.reason ?? frame.error.message ?? "DDP error"));
        else p.resolve(frame.result);
        return;
      }
      case "nosub":
        log.warn("realtime subscription refused", frame.error);
        return;
      case "changed":
        this.onChanged(frame.collection, frame.fields ?? {});
        return;
    }
  }

  private onChanged(collection: string, fields: { eventName?: string; args?: unknown[] }): void {
    const args = (fields.args ?? []).map((a) => normalizeEjson(a));
    const event = fields.eventName ?? "";
    if (collection === "stream-room-messages") {
      const msg = args[0] as RcMessage | undefined;
      if (msg && msg._id && msg.rid) this.emit("message", msg);
      return;
    }
    if (collection === "stream-notify-user" && event.endsWith("/subscriptions-changed")) {
      const [action, sub] = args as [string, RcSubscription];
      if (sub?.rid && action === "inserted") this.watchRoom(sub.rid);
      this.emit("subscription", action, sub);
      return;
    }
    if (collection === "stream-notify-room" && event.endsWith("/deleteMessage")) {
      const rid = event.split("/")[0];
      const payload = args[0] as { _id?: string } | undefined;
      if (payload?._id) this.emit("deleted", { rid, _id: payload._id });
    }
  }
}
