import type { Chat, ChatMessage, Log } from "../ports";
import { escapeRegex, hhmm, messageBody } from "./format";

export interface InboundFile {
  data: Buffer;
  filename: string;
  mime: string;
}

const MAX_FILE = 50 * 1024 * 1024;

export async function downloadFiles(chat: Chat, msg: ChatMessage, log: Log): Promise<InboundFile[]> {
  const out: InboundFile[] = [];
  for (const f of msg.files) {
    if (/^thumb-/.test(f.name)) continue;
    try {
      const file = await chat.download(f);
      if (!file) continue;
      if (file.data.length > MAX_FILE) {
        log.info("skipping large file", f.name, file.data.length);
        continue;
      }
      out.push({ data: file.data, filename: file.name, mime: file.mime });
    } catch (err) {
      log.warn("file download failed", f.name, String(err));
    }
  }
  return out;
}

export function isMention(msg: ChatMessage, botUsername: string): boolean {
  return new RegExp(`(^|[^\\w.@-])@${escapeRegex(botUsername)}(?![\\w.-]*\\w)`, "i").test(msg.text || "");
}

/** Message text as the agent sees it: author first, files noted. */
export function speakerText(msg: ChatMessage): string {
  const files = msg.files.filter((f) => !/^thumb-/.test(f.name)).map((f) => f.name);
  return `@${msg.author.username}: ${messageBody(msg)}${files.length ? ` [attached: ${files.join(", ")}]` : ""}`;
}

/** Header line the channel session uses to address a message. */
export function channelHeader(msg: ChatMessage, roomLabel: string, mentioned: boolean): string {
  return `[channel ${roomLabel} | message id: ${msg.id} | from @${msg.author.username} | ${hhmm(msg.ts)}${mentioned ? " | MENTIONS YOU" : ""}]`;
}
