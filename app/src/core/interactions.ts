import type { RoomInfo, View } from "../ports";
import { PARTICIPATION_MODES, type Participation } from "../config/config";
import type { Core } from "./core";
import { canUse, checkSpend, type Actor } from "./access";
import { formatUsd, messageBody } from "./format";
import { ACTION, BUTTON, VIEW, askView, configureView, panelView, type PanelData } from "./ui";
import { startProblem } from "./router";
import { configErrorsNotice } from "./commands";

/** What the app answers a UIKit interaction with; the adapter maps it to the responder. */
export type UiResponse =
  | { kind: "none" }
  | { kind: "modal"; view: View }
  | { kind: "contextualBar"; view: View }
  | { kind: "updateContextualBar"; view: View }
  | { kind: "errors"; viewId: string; errors: { [field: string]: string } };

export interface BlockAction {
  actionId: string;
  value?: string;
  blockId?: string;
  user: Actor;
  triggerId: string;
  /** "message" for buttons on messages, "view" for modals and the contextual bar. */
  container: { type: "message" | "view"; id: string };
  roomId?: string;
  messageId?: string;
  threadId?: string;
}

export interface ViewSubmit {
  viewId: string;
  /** state[blockId][actionId] = value */
  state: { [blockId: string]: { [actionId: string]: unknown } };
  user: Actor;
  triggerId: string;
}

export interface ActionButton {
  actionId: string;
  user: Actor;
  triggerId: string;
  roomId: string;
  messageId?: string;
  threadId?: string;
}

const NONE: UiResponse = { kind: "none" };

/** Buttons, menus, modals and the room panel. */
export class Interactions {
  constructor(private readonly core: Core) {}

  // ------------------------------------------------------------------ entry points

  async blockAction(a: BlockAction): Promise<UiResponse> {
    const { sessions, store, chat } = this.core;
    const value = a.value || "";
    switch (a.actionId) {
      case ACTION.approve:
      case ACTION.deny: {
        const res = await sessions.decide(value, a.actionId === ACTION.approve, a.user, null);
        if (!res.ok && a.roomId) await chat.ephemeral(a.user.id, a.roomId, res.message, { threadId: a.threadId || null }).catch(() => undefined);
        return NONE;
      }
      case ACTION.stop: {
        const rec = await store.session(value);
        if (!rec || rec.status !== "active") return NONE;
        if (!(await this.mayUse(a.user, rec.roomId))) return NONE;
        const stopped = await sessions.stop(rec, a.user.username);
        if (!stopped) await chat.ephemeral(a.user.id, rec.roomId, "Nothing is running there right now.", { threadId: rec.threadId }).catch(() => undefined);
        return NONE;
      }
    }
    // Everything else lives in the room panel.
    const roomId = this.panelRoomId(a);
    if (!roomId) return NONE;
    const room = await chat.room(roomId);
    if (!room) return NONE;
    const notice = await this.panelAction(a, room);
    return { kind: "updateContextualBar", view: await this.panel(room, a.user, notice) };
  }

  async viewSubmit(v: ViewSubmit): Promise<UiResponse> {
    const { chat } = this.core;
    const parts = v.viewId.split(":");
    if (parts[0] === VIEW.ask) {
      const room = await chat.room(parts[1]);
      const msg = await chat.getMessage(parts[2]);
      const req = v.state.request ? v.state.request.text : undefined;
      const request = typeof req === "string" ? req.trim() : "";
      if (!request) return { kind: "errors", viewId: v.viewId, errors: { request: "Say what Claude should do." } };
      if (!room || !msg) return { kind: "errors", viewId: v.viewId, errors: { request: "That message is no longer available." } };
      const problem = await this.taskBlocked(v.user, room);
      if (problem) return { kind: "errors", viewId: v.viewId, errors: { request: problem } };
      const rootId = msg.threadId || msg.id;
      try {
        await this.core.router.startTask({ room, rootId, author: v.user, request, about: msg, origin: "ask" });
      } catch (err) {
        const text = startProblem(err);
        if (!text) throw err;
        this.core.log.error("could not start an Ask Claude request", String(err));
        return { kind: "errors", viewId: v.viewId, errors: { request: text } };
      }
      return NONE;
    }
    if (parts[0] === VIEW.configure) {
      const room = await chat.room(parts[1]);
      const raw = v.state.participation ? v.state.participation[ACTION.participation] : undefined;
      if (!room || typeof raw !== "string") return NONE;
      if (!(await this.mayUse(v.user, room.id))) return NONE;
      const mode = raw === "default" ? null : PARTICIPATION_MODES.indexOf(raw as Participation) >= 0 ? (raw as Participation) : undefined;
      if (mode === undefined) return NONE;
      const res = await this.core.tools.applyParticipation(room, mode, v.user.username);
      if (!res.ok) return { kind: "errors", viewId: v.viewId, errors: { participation: res.message } };
      await chat.ephemeral(v.user.id, room.id, res.message).catch(() => undefined);
      return NONE;
    }
    return NONE;
  }

  async actionButton(b: ActionButton): Promise<UiResponse> {
    const { chat } = this.core;
    const room = await chat.room(b.roomId);
    if (!room) return NONE;
    if (b.actionId === BUTTON.roomPanel) return { kind: "contextualBar", view: await this.panel(room, b.user) };
    if (b.actionId === BUTTON.askAboutMessage && b.messageId) {
      const problem = await this.taskBlocked(b.user, room);
      if (problem) {
        await chat.ephemeral(b.user.id, room.id, problem, { threadId: b.threadId || null }).catch(() => undefined);
        return NONE;
      }
      const msg = await chat.getMessage(b.messageId);
      return { kind: "modal", view: askView(room.id, b.messageId, msg ? messageBody(msg) || "(no text)" : "") };
    }
    return NONE;
  }

  /** `/claude configure` with a trigger: the settings modal. */
  async openConfigure(triggerId: string, user: Actor, room: RoomInfo): Promise<void> {
    const { tools, sessions, store, chat } = this.core;
    const s = sessions.settingsFor(room);
    const notice = await configErrorsNotice(this.core, user.id);
    const access = (await tools.describeAccess(room)) + (notice ? `\n\n${notice}` : "");
    if (room.type === "d") {
      await chat.ephemeral(user.id, room.id, access);
      return;
    }
    const current = (await store.channel(room.id)).participation || "default";
    await chat.openView(triggerId, user.id, "modal", configureView(room.id, room.label, access, current, s.participation, s.memberEdits !== "block"));
  }

  /** `/claude panel`: the room's Claude panel. */
  async openPanel(triggerId: string, user: Actor, room: RoomInfo): Promise<void> {
    await this.core.chat.openView(triggerId, user.id, "contextualBar", await this.panel(room, user));
  }

  // ------------------------------------------------------------------ helpers

  private async mayUse(user: Actor, roomId: string): Promise<boolean> {
    const d = await canUse(this.core.config, this.core.chat, user);
    if (d.ok) return true;
    await this.core.chat.ephemeral(user.id, roomId, "You don't have access to Claude on this server.").catch(() => undefined);
    return false;
  }

  /** Why a person can't hand Claude a task in this room right now, if they can't. */
  private async taskBlocked(user: Actor, room: RoomInfo): Promise<string | undefined> {
    const { config, chat, sessions, store } = this.core;
    if (!(await chat.isMember(room.id))) return `Claude is not a member of ${room.label}. Add @${chat.bot.username} to the room first.`;
    const d = await canUse(config, chat, user);
    if (!d.ok) return "You don't have access to Claude on this server.";
    const settings = sessions.settingsFor(room);
    if (!settings.enabled) return `Claude is not enabled in ${room.label}.`;
    const spend = await checkSpend(config, store, room.id, settings);
    if (!spend.ok) return spend.reason;
    return undefined;
  }

  private panelRoomId(a: BlockAction): string | undefined {
    if (a.container.type === "view" && a.container.id.indexOf(`${VIEW.panel}:`) === 0) return a.container.id.slice(VIEW.panel.length + 1);
    return a.roomId;
  }

  /** Apply a click in the panel; returns a short notice to show at the top. */
  private async panelAction(a: BlockAction, room: RoomInfo): Promise<string | undefined> {
    const { store, routines, sessions, tools } = this.core;
    const value = a.value || "";
    switch (a.actionId) {
      case ACTION.refresh:
        return undefined;
      case ACTION.participation: {
        if (!(await this.mayUse(a.user, room.id))) return undefined;
        const mode = value === "default" ? null : PARTICIPATION_MODES.indexOf(value as Participation) >= 0 ? (value as Participation) : undefined;
        if (mode === undefined) return undefined;
        return (await tools.applyParticipation(room, mode, a.user.username)).message;
      }
      case ACTION.routinePause:
      case ACTION.routineResume:
      case ACTION.routineDelete: {
        const r = await store.routine(value);
        if (!r || r.roomId !== room.id) return "That routine no longer exists.";
        if (!(await this.mayUse(a.user, room.id))) return undefined;
        const s = sessions.settingsFor(room);
        if (s.memberEdits === "block" && r.createdBy !== a.user.username) return `Only @${r.createdBy} can change this routine here.`;
        if (a.actionId === ACTION.routineDelete) {
          await routines.remove(r.id);
          await store.audit({ roomId: room.id, actor: a.user.username, action: "routine.delete", detail: { id: r.id, title: r.title } });
          return `Deleted ${r.title}.`;
        }
        try {
          await routines.update(r.id, { enabled: a.actionId === ACTION.routineResume });
        } catch (err) {
          return String((err as Error).message || err);
        }
        await store.audit({ roomId: room.id, actor: a.user.username, action: "routine.update", detail: { id: r.id, enabled: a.actionId === ACTION.routineResume } });
        return a.actionId === ACTION.routineResume ? `Resumed ${r.title}.` : `Paused ${r.title}.`;
      }
      case ACTION.restartChannel: {
        if (!(await this.mayUse(a.user, room.id))) return undefined;
        const ch = await sessions.active("channel", room.id, null);
        if (!ch) return "No channel session is running.";
        await sessions.stop(ch, a.user.username).catch(() => false);
        await sessions.close(ch, `restart by @${a.user.username}`, { archive: this.core.config.sessions.archiveOnRestart });
        return "Channel session restarted; the next message starts a fresh one.";
      }
    }
    return undefined;
  }

  async panelData(room: RoomInfo, user: Actor): Promise<PanelData> {
    const { store, sessions, tools, config } = this.core;
    const s = sessions.settingsFor(room);
    const isChannel = room.type === "c" || room.type === "p";
    const month = await store.monthSpendCents(room.id);
    const spend = `*Spend this month here*: ${formatUsd(month)}${s.monthlySpendLimitUsd ? ` of ${formatUsd(s.monthlySpendLimitUsd * 100)}` : ""}${
      config.spend.monthlyLimitUsd ? `\nServer limit: ${formatUsd(config.spend.monthlyLimitUsd * 100)}` : ""
    }`;
    return {
      roomId: room.id,
      roomLabel: room.label,
      isChannel,
      canEdit: s.memberEdits !== "block",
      participation: isChannel ? (await store.channel(room.id)).participation : null,
      defaultParticipation: s.participation,
      access: await tools.describeAccess(room),
      working: await store.activeThreadSessionsInRoom(room.id),
      channelSession: isChannel ? await sessions.active("channel", room.id, null) : undefined,
      routines: await store.routinesInRoom(room.id),
      spend,
      webhookBase: await this.core.webhookBase(),
    };
  }

  async panel(room: RoomInfo, user: Actor, notice?: string): Promise<View> {
    const view = panelView(await this.panelData(room, user));
    if (notice) view.blocks.unshift({ type: "context", elements: [{ type: "mrkdwn", text: notice }] });
    return view;
  }
}
