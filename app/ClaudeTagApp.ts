import type {
  IAppAccessors,
  IConfigurationExtend,
  IConfigurationModify,
  IEnvironmentRead,
  IHttp,
  ILogger,
  IModify,
  IPersistence,
  IRead,
} from "@rocket.chat/apps-engine/definition/accessors";
import { ApiSecurity, ApiVisibility, type IApiEndpoint, type IApiEndpointInfo, type IApiRequest, type IApiResponse } from "@rocket.chat/apps-engine/definition/api";
import { App } from "@rocket.chat/apps-engine/definition/App";
import type {
  IMessage,
  IMessageDeleteContext,
  IMessageReactionContext,
  IPostMessageDeleted,
  IPostMessageReacted,
  IPostMessageSent,
  IPostMessageUpdated,
} from "@rocket.chat/apps-engine/definition/messages";
import type { IAppInfo } from "@rocket.chat/apps-engine/definition/metadata";
import type { IPostRoomUserJoined, IPostRoomUserLeave, IRoomUserJoinedContext, IRoomUserLeaveContext } from "@rocket.chat/apps-engine/definition/rooms";
import { StartupType, type IJobContext, type IProcessor } from "@rocket.chat/apps-engine/definition/scheduler";
import type { ISetting } from "@rocket.chat/apps-engine/definition/settings";
import type { ISlashCommand, SlashCommandContext } from "@rocket.chat/apps-engine/definition/slashcommands";
import { MessageActionContext, UIActionButtonContext } from "@rocket.chat/apps-engine/definition/ui";
import type {
  IUIKitInteractionHandler,
  IUIKitResponse,
  UIKitActionButtonInteractionContext,
  UIKitBlockInteractionContext,
  UIKitInteractionContext,
  UIKitViewCloseInteractionContext,
  UIKitViewSubmitInteractionContext,
} from "@rocket.chat/apps-engine/definition/uikit";
import { SETTINGS } from "./src/config/settings";
import type { Core } from "./src/core/core";
import { parseSlashArgs } from "./src/core/commands";
import type { UiResponse } from "./src/core/interactions";
import { BUTTON } from "./src/core/ui";
import { resetEnsureCache } from "./src/runtime/managed-agents";
import { clearChatCaches, viewParam } from "./src/rc/chat";
import { fromMessage } from "./src/rc/convert";
import { JOB, coreFor, invalidateConfig, makeLog, type CallAccessors } from "./src/rc/context";

const PUMP_BUDGET_MS = 18000;
let lastAuditPrune = 0;

export class ClaudeTagApp
  extends App
  implements IPostMessageSent, IPostMessageUpdated, IPostMessageDeleted, IPostMessageReacted, IPostRoomUserJoined, IPostRoomUserLeave, IUIKitInteractionHandler
{
  constructor(info: IAppInfo, logger: ILogger, accessors: IAppAccessors) {
    super(info, logger, accessors);
  }

  core(a: CallAccessors): Promise<Core> {
    return coreFor(this.getID(), this.getLogger(), a);
  }

  /** Run fn with a core; errors are logged, never thrown into Rocket.Chat. */
  async guarded(what: string, a: CallAccessors, fn: (core: Core) => Promise<void>): Promise<void> {
    try {
      await fn(await this.core(a));
    } catch (err) {
      this.getLogger().error(`${what} failed`, String((err as Error) && (err as Error).stack ? (err as Error).stack : err));
    }
  }

  // ------------------------------------------------------------------ setup

  protected async extendConfiguration(configuration: IConfigurationExtend): Promise<void> {
    for (const s of SETTINGS) {
      await configuration.settings.provideSetting({
        id: s.id,
        type: s.type as any,
        packageValue: s.packageValue,
        required: s.required,
        public: s.public,
        multiline: s.multiline,
        section: s.section,
        i18nLabel: s.i18nLabel,
        i18nDescription: s.i18nDescription,
        values: s.values,
      } as ISetting);
    }

    await configuration.slashCommands.provideSlashCommand(new ClaudeCommand(this));

    await configuration.api.provideApi({
      visibility: ApiVisibility.PUBLIC,
      security: ApiSecurity.UNSECURE,
      endpoints: [new WebhookEndpoint(this), new HealthEndpoint(this)],
    });

    await configuration.scheduler.registerProcessors(this.processors());

    configuration.ui.registerButton({
      actionId: BUTTON.roomPanel,
      labelI18n: "claude_panel_button",
      context: UIActionButtonContext.ROOM_ACTION,
      category: "ai",
    });
    configuration.ui.registerButton({
      actionId: BUTTON.askAboutMessage,
      labelI18n: "ask_claude_button",
      context: UIActionButtonContext.MESSAGE_ACTION,
      category: "ai",
      when: { messageActionContext: [MessageActionContext.MESSAGE, MessageActionContext.MESSAGE_MOBILE, MessageActionContext.THREADS] },
    });
  }

  private processors(): IProcessor[] {
    const job = (id: string, fn: (core: Core, data: IJobContext) => Promise<void>, startupSetting?: IProcessor["startupSetting"]): IProcessor => ({
      id,
      ...(startupSetting ? { startupSetting } : {}),
      processor: async (data: IJobContext, read: IRead, modify: IModify, http: IHttp, persis: IPersistence) => {
        await this.guarded(`job ${id}`, { read, modify, http, persis }, (core) => fn(core, data));
      },
    });
    return [
      // Safety net: picks up sessions with work in flight after a restart or a lost kick.
      job(JOB.pump, (core) => core.sessions.pumpAll(PUMP_BUDGET_MS), { type: StartupType.RECURRING, interval: "15 seconds", skipImmediate: true }),
      job(JOB.pumpKick, (core) => core.sessions.pumpAll(PUMP_BUDGET_MS)),
      job(
        JOB.tick,
        async (core) => {
          await core.routines.tick();
          await core.sessions.sweepApprovals();
          if (Date.now() - lastAuditPrune > 86400000) {
            lastAuditPrune = Date.now();
            await core.store.pruneAudit();
          }
        },
        { type: StartupType.RECURRING, interval: "30 seconds", skipImmediate: true },
      ),
      job(JOB.ambientFlush, (core, data) => core.router.flushAmbient(String(data.roomId))),
      job(JOB.followFlush, (core, data) => core.routines.flushFollow(String(data.routineId))),
      job(JOB.routineRun, async (core, data) => {
        const r = await core.store.routine(String(data.routineId));
        if (r && r.enabled) await core.routines.run(r, typeof data.payload === "string" ? data.payload : undefined);
      }),
    ];
  }

  public async onEnable(environment: IEnvironmentRead, configurationModify: IConfigurationModify): Promise<boolean> {
    invalidateConfig();
    clearChatCaches();
    return true;
  }

  public async onSettingUpdated(setting: ISetting, configurationModify: IConfigurationModify, read: IRead, http: IHttp): Promise<void> {
    invalidateConfig();
    clearChatCaches();
    resetEnsureCache();
  }

  // ------------------------------------------------------------------ events

  public async executePostMessageSent(message: IMessage, read: IRead, http: IHttp, persis: IPersistence, modify: IModify): Promise<void> {
    if (!message.id || (message.room && (message.room.type as string) === "l")) return;
    await this.guarded("message", { read, http, persis, modify }, (core) => core.router.onMessage(fromMessage(message)));
  }

  public async executePostMessageUpdated(message: IMessage, read: IRead, http: IHttp, persis: IPersistence, modify: IModify): Promise<void> {
    if (!message.id || !message.editedAt) return;
    await this.guarded("edit", { read, http, persis, modify }, (core) => core.router.onEdited(fromMessage(message)));
  }

  public async executePostMessageDeleted(message: IMessage, read: IRead, http: IHttp, persis: IPersistence, modify: IModify, context: IMessageDeleteContext): Promise<void> {
    if (!message.id || !message.room) return;
    await this.guarded("delete", { read, http, persis, modify }, (core) => core.router.onDeleted(message.room.id, String(message.id)));
  }

  public async executePostMessageReacted(context: IMessageReactionContext, read: IRead, http: IHttp, persis: IPersistence, modify: IModify): Promise<void> {
    if (!context.isReacted || !context.message || !context.user) return;
    await this.guarded("reaction", { read, http, persis, modify }, (core) =>
      core.router.onReaction(fromMessage(context.message), { id: context.user.id, username: context.user.username }, context.reaction, context.isReacted),
    );
  }

  public async executePostRoomUserJoined(context: IRoomUserJoinedContext, read: IRead, http: IHttp, persis: IPersistence, modify?: IModify): Promise<void> {
    if (!modify) return;
    await this.guarded("join", { read, http, persis, modify }, (core) => core.router.onUserJoined(context.room.id, context.joiningUser.id));
  }

  public async executePostRoomUserLeave(context: IRoomUserLeaveContext, read: IRead, http: IHttp, persis: IPersistence, modify?: IModify): Promise<void> {
    await this.guarded("leave", { read, http, persis, modify }, (core) => core.router.onUserLeft(context.room.id, context.leavingUser.id));
  }

  // ------------------------------------------------------------------ UIKit

  private respond(context: UIKitInteractionContext, r: UiResponse): IUIKitResponse {
    const responder = context.getInteractionResponder();
    switch (r.kind) {
      case "modal":
        return responder.openModalViewResponse(viewParam(r.view, this.getID()));
      case "contextualBar":
        return responder.openContextualBarViewResponse(viewParam(r.view, this.getID()));
      case "updateContextualBar":
        return responder.updateContextualBarViewResponse(viewParam(r.view, this.getID()));
      case "errors":
        return responder.viewErrorResponse({ viewId: r.viewId, errors: r.errors });
      default:
        return responder.successResponse();
    }
  }

  private async interact(what: string, context: UIKitInteractionContext, a: CallAccessors, fn: (core: Core) => Promise<UiResponse>): Promise<IUIKitResponse> {
    let res: UiResponse = { kind: "none" };
    await this.guarded(what, a, async (core) => {
      res = await fn(core);
    });
    return this.respond(context, res);
  }

  public async executeBlockActionHandler(context: UIKitBlockInteractionContext, read: IRead, http: IHttp, persis: IPersistence, modify: IModify): Promise<IUIKitResponse> {
    const d = context.getInteractionData();
    return this.interact("block action", context, { read, http, persis, modify }, (core) =>
      core.interactions.blockAction({
        actionId: d.actionId,
        value: d.value,
        blockId: d.blockId,
        user: { id: d.user.id, username: d.user.username, name: d.user.name },
        triggerId: d.triggerId,
        container: { type: (d.container.type as string) === "view" ? "view" : "message", id: d.container.id },
        roomId: d.room ? d.room.id : undefined,
        messageId: d.message ? d.message.id : undefined,
        threadId: d.message && d.message.threadId ? d.message.threadId : d.threadId,
      }),
    );
  }

  public async executeViewSubmitHandler(context: UIKitViewSubmitInteractionContext, read: IRead, http: IHttp, persis: IPersistence, modify: IModify): Promise<IUIKitResponse> {
    const d = context.getInteractionData();
    return this.interact("view submit", context, { read, http, persis, modify }, (core) =>
      core.interactions.viewSubmit({
        viewId: d.view.id,
        state: (d.view.state || {}) as { [blockId: string]: { [actionId: string]: unknown } },
        user: { id: d.user.id, username: d.user.username, name: d.user.name },
        triggerId: d.triggerId,
      }),
    );
  }

  public async executeViewClosedHandler(context: UIKitViewCloseInteractionContext): Promise<IUIKitResponse> {
    return context.getInteractionResponder().successResponse();
  }

  public async executeActionButtonHandler(context: UIKitActionButtonInteractionContext, read: IRead, http: IHttp, persis: IPersistence, modify: IModify): Promise<IUIKitResponse> {
    const d = context.getInteractionData();
    return this.interact("action button", context, { read, http, persis, modify }, (core) =>
      core.interactions.actionButton({
        actionId: d.actionId,
        user: { id: d.user.id, username: d.user.username, name: d.user.name },
        triggerId: d.triggerId,
        roomId: d.room.id,
        messageId: d.message ? d.message.id : undefined,
        threadId: d.message && d.message.threadId ? d.message.threadId : d.threadId,
      }),
    );
  }
}

/** `/claude <command>` or `/claude <request>`. */
class ClaudeCommand implements ISlashCommand {
  command = "claude";
  i18nParamsExample = "claude_command_params";
  i18nDescription = "claude_command_description";
  providesPreview = false;

  constructor(private readonly app: ClaudeTagApp) {}

  async executor(context: SlashCommandContext, read: IRead, modify: IModify, http: IHttp, persis: IPersistence): Promise<void> {
    await this.app.guarded("slash command", { read, modify, http, persis }, async (core) => {
      const sender = context.getSender();
      const room = await core.chat.room(context.getRoom().id);
      if (!room) return;
      const author = { id: sender.id, username: sender.username, name: sender.name };
      const threadId = context.getThreadId() || null;
      const args = context.getArguments();
      const cmd = parseSlashArgs(args);
      if (cmd) {
        if (!(await core.router.allowed(author, room, true))) return;
        const threadSession = threadId ? await core.sessions.active("thread", room.id, threadId) : undefined;
        await core.commands.run(cmd, { room, author, threadId, triggerId: context.getTriggerId(), via: "slash", threadSession });
        return;
      }
      const problem = await core.router.slashRequest(room, author, threadId, args.join(" "));
      if (problem) await core.chat.ephemeral(author.id, room.id, problem, { threadId });
    });
  }
}

/** POST /api/apps/public/<app id>/routines/<routine id>: webhook triggers. */
class WebhookEndpoint implements IApiEndpoint {
  path = "routines/:id";

  constructor(private readonly app: ClaudeTagApp) {}

  async post(request: IApiRequest, endpoint: IApiEndpointInfo, read: IRead, modify: IModify, http: IHttp, persis: IPersistence): Promise<IApiResponse> {
    let res: IApiResponse = { status: 500, content: { error: "internal error" } };
    await this.app.guarded("webhook", { read, modify, http, persis }, async (core) => {
      const headers = request.headers || {};
      const secret = headers["x-routine-secret"] || headers["X-Routine-Secret"];
      const check = await core.routines.acceptWebhook(String(request.params.id || ""), secret);
      if (check.status !== 202 || !check.routine) {
        res = { status: check.status, content: { error: check.message } };
        return;
      }
      const body = request.content;
      const payload = typeof body === "string" ? body : body == null ? "" : JSON.stringify(body, null, 2);
      await modify.getScheduler().scheduleOnce({ id: JOB.routineRun, when: new Date(), data: { routineId: check.routine.id, payload: payload.slice(0, 20000) } });
      res = { status: 202, content: { status: "accepted" } };
    });
    return res;
  }
}

/** GET /api/apps/public/<app id>/health */
class HealthEndpoint implements IApiEndpoint {
  path = "health";

  constructor(private readonly app: ClaudeTagApp) {}

  async get(request: IApiRequest, endpoint: IApiEndpointInfo, read: IRead, modify: IModify, http: IHttp, persis: IPersistence): Promise<IApiResponse> {
    const log = makeLog(this.app.getLogger());
    try {
      const core = await this.app.core({ read, modify, http, persis });
      const active = await core.store.activeSessions();
      return { status: 200, content: { ok: true, version: this.app.getVersion(), runtime: core.runtime.name, activeSessions: active.length } };
    } catch (err) {
      log.error("health failed", String(err));
      return { status: 500, content: { ok: false } };
    }
  }
}
