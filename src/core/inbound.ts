import type { RcFile, RcMessage } from "../rocketchat/types.js";
import type { Chat } from "./chat.js";
import type { InboundFile } from "./pump.js";
import { hhmm } from "./format.js";
import { log } from "../log.js";

const MAX_FILE = 50 * 1024 * 1024;

/** Files attached to a message, without Rocket.Chat's generated thumbnails. */
export function messageFiles(msg: RcMessage): RcFile[] {
  const seen = new Set<string>();
  const out: RcFile[] = [];
  for (const f of [msg.file, ...(msg.files ?? [])]) {
    if (!f || seen.has(f._id) || f.name?.startsWith("thumb-")) continue;
    seen.add(f._id);
    out.push(f);
  }
  return out;
}

export async function downloadFiles(chat: Chat, msg: RcMessage): Promise<InboundFile[]> {
  const out: InboundFile[] = [];
  for (const f of messageFiles(msg)) {
    if (f.size && f.size > MAX_FILE) {
      log.info("skipping large file", { name: f.name, size: f.size });
      continue;
    }
    try {
      const data = await chat.rest.download(`/file-upload/${f._id}/${encodeURIComponent(f.name)}`, MAX_FILE);
      out.push({ data, filename: f.name, mime: f.type ?? "application/octet-stream" });
    } catch (err) {
      log.warn("file download failed", { name: f.name, err: String(err) });
    }
  }
  return out;
}

export function isMention(msg: RcMessage, botUserId: string, botUsername: string): boolean {
  if (msg.mentions?.some((m) => m._id === botUserId || m.username === botUsername)) return true;
  return new RegExp(`(^|[^\\w])@${botUsername.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(msg.msg ?? "");
}

/** Message text as the agent sees it: author first, files noted. */
export function speakerText(msg: RcMessage): string {
  const files = messageFiles(msg).map((f) => f.name);
  const body = (msg.msg ?? "").trim() || msg.attachments?.map((a) => a.description ?? a.text ?? a.title ?? "").join(" ").trim() || "";
  return `@${msg.u.username}: ${body}${files.length ? ` [attached: ${files.join(", ")}]` : ""}`;
}

/** Header line the channel session uses to address a message. */
export function channelHeader(msg: RcMessage, roomLabel: string, mentioned: boolean): string {
  return `[channel ${roomLabel} | message id: ${msg._id} | from @${msg.u.username} | ${hhmm(msg.ts)}${mentioned ? " | MENTIONS YOU" : ""}]`;
}
