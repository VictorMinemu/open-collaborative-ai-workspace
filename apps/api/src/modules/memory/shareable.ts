import { detectSensitive, hasBlockingFinding, MEMORY_LIMITS } from "@ocw/contracts";
import { memoryFiles, memoryScopes, type Tx } from "@ocw/db";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { sha256Hex } from "../../lib/crypto";
import { HttpError } from "../../lib/errors";
import type { MemoryService } from "./index";

/** A reference is only a shortcut to an already readable, writable-by-issuer shared note.
 * The original file service applies scope and folder policy to each person. Nothing here
 * changes independent memory permissions or accepts a write on another person's behalf. */
export async function shareableMemory(
  tx: Tx,
  memory: MemoryService,
  owner: string,
  id: string,
  readers: readonly string[],
) {
  const [row] = await tx
    .select({
      scopeId: memoryFiles.scopeId,
      version: memoryFiles.version,
      stamp: sql<string>`${memoryFiles}.xmin::text`,
    })
    .from(memoryFiles)
    .innerJoin(memoryScopes, eq(memoryFiles.scopeId, memoryScopes.id))
    .where(
      and(
        eq(memoryFiles.id, id),
        inArray(memoryScopes.kind, ["org", "unit"]),
        isNull(memoryFiles.personalOwnerUserId),
        isNull(memoryFiles.deletedAt),
        eq(memoryFiles.outsideContent, false),
      ),
    )
    .for("share", { of: memoryFiles });
  if (!row) return null;
  try {
    const source = await memory.readFile(tx, { kind: "user", userId: owner }, { fileId: id });
    if (
      source.scopeId !== row.scopeId ||
      source.version !== row.version ||
      source.bytes > MEMORY_LIMITS.fileBytes ||
      !source.viewerCan.includes("write") ||
      source.outsideContent ||
      hasBlockingFinding(detectSensitive(source.content).findings)
    )
      return null;
    for (const userId of new Set(readers)) {
      const item = await memory.readFile(tx, { kind: "user", userId }, { fileId: id });
      if (item.version !== row.version || item.scopeId !== row.scopeId || item.outsideContent) return null;
    }
    return {
      ...row,
      name: source.path.slice(source.path.lastIndexOf("/") + 1),
      content: source.content,
      digest: sha256Hex(source.content),
      bytes: source.bytes,
      updatedAt: source.updatedAt,
    };
  } catch (err) {
    if (err instanceof HttpError && [403, 404].includes(err.statusCode)) return null;
    throw err;
  }
}
