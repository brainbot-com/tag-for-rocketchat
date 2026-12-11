import { RocketChatAssociationModel, RocketChatAssociationRecord } from "@rocket.chat/apps-engine/definition/metadata";
import type { IPersistence, IPersistenceRead } from "@rocket.chat/apps-engine/definition/accessors";
import type { KV } from "../ports";

interface Row {
  k: string;
  v: unknown;
}

const keyAssoc = (key: string) => new RocketChatAssociationRecord(RocketChatAssociationModel.MISC, `k:${key}`);
const tagAssoc = (tag: string) => new RocketChatAssociationRecord(RocketChatAssociationModel.MISC, `t:${tag}`);

/**
 * Key-value storage on Apps-Engine persistence. A record is associated with its key and
 * its tags; updateByAssociations matches the exact association list, so a key keeps the
 * tags it was first written with.
 */
export class RcKV implements KV {
  constructor(
    private readonly reader: IPersistenceRead,
    private readonly persis: IPersistence,
  ) {}

  async get<T>(key: string): Promise<T | undefined> {
    const rows = (await this.reader.readByAssociation(keyAssoc(key))) as Row[];
    if (!rows.length) return undefined;
    return rows[rows.length - 1].v as T;
  }

  async put(key: string, value: unknown, tags: string[] = []): Promise<void> {
    const assocs = [keyAssoc(key)];
    const seen: { [t: string]: true } = {};
    for (const t of tags) {
      if (seen[t]) continue;
      seen[t] = true;
      assocs.push(tagAssoc(t));
    }
    await this.persis.updateByAssociations(assocs, { k: key, v: value }, true);
  }

  async del(key: string): Promise<void> {
    await this.persis.removeByAssociation(keyAssoc(key));
  }

  async list<T>(tag: string): Promise<T[]> {
    const rows = (await this.reader.readByAssociation(tagAssoc(tag))) as Row[];
    return rows.map((r) => r.v as T);
  }

  async delTag(tag: string): Promise<void> {
    await this.persis.removeByAssociation(tagAssoc(tag));
  }
}
