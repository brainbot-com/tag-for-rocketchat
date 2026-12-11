import type { ChatMessage } from "../ports";

export type ChecklistStatus = "pending" | "in_progress" | "done" | "skipped" | "failed";
export interface ChecklistItem {
  text: string;
  status: ChecklistStatus;
}

const ICON: Record<ChecklistStatus, string> = {
  done: ":white_check_mark:",
  in_progress: ":hourglass_flowing_sand:",
  pending: ":white_large_square:",
  skipped: ":fast_forward:",
  failed: ":x:",
};

export function renderChecklist(items: ChecklistItem[], opts: { title?: string; running: boolean; stopHint?: string }): string {
  const lines: string[] = [];
  if (opts.title) lines.push(`*${opts.title}*`);
  for (const it of items) {
    const label = it.status === "done" ? `Done: ${it.text}` : it.status === "in_progress" ? `In progress: ${it.text}` : it.text;
    lines.push(`${ICON[it.status] || ICON.pending} ${label}`);
  }
  if (opts.running && opts.stopHint) lines.push(`_${opts.stopHint}_`);
  return lines.join("\n");
}

/** Rocket.Chat's default Message_MaxAllowedSize is 5000 characters. */
export function splitMessage(text: string, max = 4800): string[] {
  if (text.length <= max) return [text];
  const parts: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n\n", max);
    if (cut < max * 0.5) cut = rest.lastIndexOf("\n", max);
    if (cut < max * 0.5) cut = rest.lastIndexOf(" ", max);
    if (cut <= 0) cut = max;
    let chunk = rest.slice(0, cut);
    rest = rest.slice(cut).replace(/^\s+/, "");
    // Keep fenced code blocks balanced across chunks.
    const fences = (chunk.match(/```/g) || []).length;
    if (fences % 2 === 1) {
      chunk += "\n```";
      rest = "```\n" + rest;
    }
    parts.push(chunk);
  }
  if (rest.trim()) parts.push(rest);
  return parts;
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max - 1) + "…";
}

export function hhmm(ts: string | number | Date): string {
  return new Date(ts).toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

export function messageBody(m: ChatMessage): string {
  return (m.text || "").trim() || (m.attachmentText || "").trim();
}

/** One line of a transcript handed to the agent. */
export function transcriptLine(m: ChatMessage, botUserId: string): string {
  const who = m.author.id === botUserId ? "Claude (you, earlier)" : `@${m.author.username}`;
  const names: string[] = [];
  for (const f of m.files) if (names.indexOf(f.name) < 0) names.push(f.name);
  const fileNote = names.length ? ` [files: ${names.join(", ")}]` : "";
  return `[${hhmm(m.ts)} | id ${m.id}] ${who}: ${messageBody(m)}${fileNote}`;
}

export function attributionLine(opts: { originLabel: string; originLink?: string; requester?: string | null; approvedBy?: string }): string {
  if (opts.approvedBy) return `_Sent by Claude, approved by @${opts.approvedBy}_`;
  const where = opts.originLink ? `[${opts.originLabel}](${opts.originLink})` : opts.originLabel;
  return `_Sent by Claude in ${where}${opts.requester ? ` on behalf of @${opts.requester}` : ""}_`;
}

export function footer(model: string, fast: boolean): string {
  return `_${model}${fast ? " · fast" : ""} · \`/claude help\`_`;
}

export function formatUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

export function uniq<T>(items: T[]): T[] {
  const out: T[] = [];
  for (const i of items) if (out.indexOf(i) < 0) out.push(i);
  return out;
}

export function splitList(value: string | undefined | null): string[] {
  return (value || "")
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
