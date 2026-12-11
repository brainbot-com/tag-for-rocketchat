import type { Block } from "../ports";
import type { RoutineRecord, SessionRecord } from "../store";
import { hhmm, truncate } from "./format";

/** UIKit blocks and views as plain JSON. The Rocket.Chat adapter adds appId to each block. */

export const ACTION = {
  approve: "approve",
  deny: "deny",
  stop: "stop",
  participation: "participation",
  routinePause: "routine_pause",
  routineResume: "routine_resume",
  routineDelete: "routine_delete",
  restartChannel: "restart_channel",
  refresh: "refresh_panel",
} as const;

export const VIEW = {
  ask: "ask_claude",
  configure: "configure",
  panel: "claude_panel",
} as const;

export const BUTTON = {
  roomPanel: "claude_room_panel",
  askAboutMessage: "claude_ask_message",
} as const;

const plain = (text: string) => ({ type: "plain_text", text, emoji: true });
const mrkdwn = (text: string) => ({ type: "mrkdwn", text });

export function section(text: string): Block {
  return { type: "section", text: mrkdwn(text) };
}

export function divider(): Block {
  return { type: "divider" };
}

function button(text: string, actionId: string, value: string, style?: "primary" | "danger"): Block {
  return { type: "button", text: plain(text), actionId, value, ...(style ? { style } : {}) };
}

export function approvalBlocks(approvalId: string): Block[] {
  return [
    {
      type: "actions",
      blockId: `approval_${approvalId}`,
      elements: [button("Approve", ACTION.approve, approvalId, "primary"), button("Deny", ACTION.deny, approvalId, "danger")],
    },
  ];
}

export function stopBlocks(sessionId: string): Block[] {
  return [{ type: "actions", blockId: `stop_${sessionId}`, elements: [button("Stop", ACTION.stop, sessionId, "danger")] }];
}

const PARTICIPATION_LABELS: { [k: string]: string } = {
  mention_only: "Mention only",
  auto: "Auto (reply when useful)",
  always_awake: "Always awake",
  thread_per_message: "Thread per message",
};

function participationSelect(current: string, defaultMode: string): Block {
  const options = [{ text: plain(`Default (${PARTICIPATION_LABELS[defaultMode] || defaultMode})`), value: "default" }].concat(
    Object.keys(PARTICIPATION_LABELS).map((k) => ({ text: plain(PARTICIPATION_LABELS[k]), value: k })),
  );
  return { type: "static_select", actionId: ACTION.participation, placeholder: plain("Participation"), options, initialValue: current };
}

export interface PanelData {
  roomId: string;
  roomLabel: string;
  isChannel: boolean;
  canEdit: boolean;
  participation: string | null;
  defaultParticipation: string;
  access: string;
  working: SessionRecord[];
  channelSession?: SessionRecord;
  routines: RoutineRecord[];
  spend: string;
  webhookBase: string;
}

export function describeRoutineShort(r: RoutineRecord, webhookBase: string): string {
  const state = r.enabled ? "" : " _(paused)_";
  if (r.kind === "schedule") {
    const next = r.nextRunAt && r.enabled ? `, next ${hhmm(r.nextRunAt)}` : "";
    return `*${r.title}*${state}\n\`${r.cron}\` (${r.timezone})${next}, by @${r.createdBy}`;
  }
  if (r.kind === "webhook") return `*${r.title}*${state}\nWebhook: ${webhookBase}/${r.id}, by @${r.createdBy}`;
  return `*${r.title}*${state}\nFollows <#${r.watchRoomId}>, by @${r.createdBy}`;
}

/** The room's Claude panel (contextual bar). */
export function panelView(d: PanelData): { id: string; title: Block; blocks: Block[] } {
  const blocks: Block[] = [];
  if (d.isChannel) {
    blocks.push({
      type: "section",
      blockId: `participation_${d.roomId}`,
      text: mrkdwn(d.canEdit ? "*Participation in this channel*" : "*Participation in this channel* (locked by an admin)"),
      ...(d.canEdit ? { accessory: participationSelect(d.participation || "default", d.defaultParticipation) } : {}),
    });
    if (!d.canEdit) blocks.push(section(PARTICIPATION_LABELS[d.participation || d.defaultParticipation] || d.defaultParticipation));
  }
  blocks.push(divider(), section(d.access));
  blocks.push(divider(), section(`*Working threads* (${d.working.length})`));
  for (const w of d.working.slice(0, 10)) {
    blocks.push(section(`${w.title || "untitled"}${w.createdBy ? ` for @${w.createdBy}` : ""}, since ${hhmm(w.createdAt)}`));
  }
  if (d.channelSession) {
    blocks.push({
      type: "section",
      blockId: `channel_${d.roomId}`,
      text: mrkdwn(`Channel session active since ${hhmm(d.channelSession.createdAt)}`),
      accessory: button("Restart", ACTION.restartChannel, d.roomId),
    });
  }
  blocks.push(divider(), section(`*Routines* (${d.routines.length})`));
  for (const r of d.routines.slice(0, 20)) {
    blocks.push({ type: "section", blockId: `routine_text_${r.id}`, text: mrkdwn(describeRoutineShort(r, d.webhookBase)) });
    blocks.push({
      type: "actions",
      blockId: `routine_${r.id}`,
      elements: [
        r.enabled ? button("Pause", ACTION.routinePause, r.id) : button("Resume", ACTION.routineResume, r.id, "primary"),
        button("Delete", ACTION.routineDelete, r.id, "danger"),
      ],
    });
  }
  blocks.push(divider(), section(d.spend));
  blocks.push({ type: "actions", blockId: `panel_${d.roomId}`, elements: [button("Refresh", ACTION.refresh, d.roomId)] });
  return { id: `${VIEW.panel}:${d.roomId}`, title: plain("Claude"), blocks };
}

/** Modal for the "Ask Claude" message action. */
export function askView(roomId: string, messageId: string, preview: string): { id: string; title: Block; blocks: Block[]; submit: Block; close: Block } {
  return {
    id: `${VIEW.ask}:${roomId}:${messageId}`,
    title: plain("Ask Claude"),
    blocks: [
      section(`About this message:\n> ${truncate(preview.replace(/\n/g, " "), 300)}`),
      {
        type: "input",
        blockId: "request",
        label: plain("What should Claude do?"),
        element: { type: "plain_text_input", actionId: "text", multiline: true, placeholder: plain("e.g. summarize this and draft a reply") },
      },
    ],
    submit: button("Ask", "submit", "submit", "primary"),
    close: button("Cancel", "close", "close"),
  };
}

/** Modal for /claude configure. */
export function configureView(roomId: string, label: string, access: string, current: string, defaultMode: string, canEdit: boolean): {
  id: string;
  title: Block;
  blocks: Block[];
  submit?: Block;
  close: Block;
} {
  const blocks: Block[] = [section(access)];
  if (canEdit) {
    blocks.push({ type: "input", blockId: "participation", label: plain(`Participation in ${label}`), element: participationSelect(current, defaultMode) });
  } else {
    blocks.push(section("_An admin has locked this channel's participation setting._"));
  }
  blocks.push(section("_Connectors, repositories, models and limits are set by a Rocket.Chat admin in the app settings._"));
  return {
    id: `${VIEW.configure}:${roomId}`,
    title: plain("Claude settings"),
    blocks,
    ...(canEdit ? { submit: button("Save", "submit", "submit", "primary") } : {}),
    close: button("Close", "close", "close"),
  };
}
