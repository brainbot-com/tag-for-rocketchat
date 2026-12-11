import type { RoomInfo } from "../ports";
import type { AgentRuntime, MemoryAttachment } from "../runtime/types";
import type { Store } from "../store";

export function slug(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "room"
  );
}

async function ensureStore(store: Store, runtime: AgentRuntime, scopeKey: string, name: string, description: string): Promise<string> {
  const existing = await store.memoryStore(scopeKey);
  if (existing) return existing.storeId;
  const id = await runtime.createMemoryStore(name, description);
  await store.saveMemoryStore(scopeKey, id, name);
  return id;
}

export interface MemoryPlan {
  attachments: MemoryAttachment[];
  /** Human/agent readable description of the mounts, for the per-session context. */
  description: string[];
}

/**
 * Memory follows places, as in Claude Tag:
 * - public channel: its channel notes (read-write) + workspace notes (read-write)
 * - private channel: its channel notes (read-write) + workspace notes (read-only)
 * - group DM: its own notes only
 * - 1:1 DM: notes for that DM only
 */
export async function planMemory(store: Store, runtime: AgentRuntime, room: RoomInfo): Promise<MemoryPlan> {
  const attachments: MemoryAttachment[] = [];
  const description: string[] = [];
  if (room.type === "d") {
    const name = room.isGroupDm ? `group-dm-${room.id.slice(0, 8).toLowerCase()}` : `dm-${slug(room.usernames[0] || room.id)}`;
    const id = await ensureStore(store, runtime, `room:${room.id}`, name, `Claude's notes for the ${room.label} on Rocket.Chat.`);
    attachments.push({ storeId: id, access: "read_write", instructions: `Notes for this ${room.isGroupDm ? "group DM" : "direct message"} only. Nothing here is shared elsewhere.` });
    description.push(`/mnt/memory/${name}/ - notes for this conversation (read-write)`);
    return { attachments, description };
  }
  const channelName = `channel-${slug(room.name || room.id)}`;
  const channelStore = await ensureStore(
    store,
    runtime,
    `room:${room.id}`,
    channelName,
    `Claude's channel notes for ${room.label} on Rocket.Chat: conventions, owners, decisions, standing instructions.`,
  );
  attachments.push({
    storeId: channelStore,
    access: "read_write",
    instructions: `Channel notes for ${room.label}. Read before working here; save channel conventions, owners, decisions and "remember for this channel" instructions here.`,
  });
  description.push(`/mnt/memory/${channelName}/ - channel notes for ${room.label} (read-write)`);
  const ws = await ensureStore(store, runtime, "workspace", "workspace-notes", "Claude's workspace-wide notes for the whole Rocket.Chat server: organization-wide conventions and facts.");
  const wsAccess = room.type === "c" ? "read_write" : "read_only";
  attachments.push({
    storeId: ws,
    access: wsAccess,
    instructions:
      wsAccess === "read_write"
        ? "Workspace notes, read in every channel. Save only facts and conventions that apply across the whole server; never content specific to one channel."
        : "Workspace notes, read-only from this private room. Save notes for this room in its channel notes instead.",
  });
  description.push(`/mnt/memory/workspace-notes/ - workspace notes shared across all channels (${wsAccess === "read_write" ? "read-write" : "read-only here"})`);
  return { attachments, description };
}
