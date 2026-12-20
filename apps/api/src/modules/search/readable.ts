import type { SharedFile } from "@ocw/contracts";
import { memoryFiles, type Tx } from "@ocw/db";
import { and, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { BOT_TURN_KINDS, createConversationAccess } from "../chat";
import type { MemoryService } from "../memory";
import { projectReadable, readableShared } from "./shared-candidates";

/** File ids are mandatory in both candidate paths. A readable scope can still contain denied folders. */
export interface ReadableSet {
  conversationIds: readonly string[];
  memoryScopeIds: readonly string[];
  memoryFileIds: readonly string[];
  ownerUserId: string | null;
  sharedFiles?: readonly SharedFile[];
  sharedItemIds?: readonly string[];
}

/** Caller runs as the authenticated viewer, or as the human of a verified agent turn. */
export async function readableSet(
  tx: Tx,
  core: Core,
  actor: { userId: string; memory: MemoryService; includeMemory?: boolean; includeShared?: boolean },
): Promise<ReadableSet> {
  const { userId, memory } = actor;
  const conversationIds = await createConversationAccess(core).readableIds(tx, userId, {
    includeArchived: true,
    kinds: BOT_TURN_KINDS,
  });
  const memoryFileIds = actor.includeMemory === false ? [] : await memory.readableFileIds(tx, userId);
  const scopes = memoryFileIds.length
    ? await tx
        .selectDistinct({ id: memoryFiles.scopeId })
        .from(memoryFiles)
        .where(
          and(
            sql`${memoryFiles.id}=any(${`{${memoryFileIds.join(",")}}`}::uuid[])`,
            isNull(memoryFiles.deletedAt),
          ),
        )
    : [];
  return {
    conversationIds,
    memoryFileIds,
    memoryScopeIds: scopes.map((s) => s.id),
    ownerUserId: userId,
    ...(actor.includeShared ? projectReadable(await readableShared(tx, core, userId)) : {}),
  };
}
