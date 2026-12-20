import { memoryFiles, type Tx } from "@ocw/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { HttpError } from "../../lib/errors";
import { isPersonalLike, personalOwnerOf } from "./access";
import { isProfileRootPath } from "./files";
import type { MemoryService } from "./index";
import { loadScope } from "./scopes";

export function protectedWorkspaceNote(path: string) {
  return isProfileRootPath(path) || path.normalize("NFKC").toLowerCase() === "person_context.md";
}

/** Intersect the owning service's folder-filtered sets before ranking or opening any note.
 * Never create a missing scope as a side effect of a read. */
export function memberMemory(files: Pick<MemoryService, "readableFileIds" | "readFile">) {
  return async (tx: Tx, readers: readonly string[], scopeId: string, noteId?: string) => {
    const userId = readers[0];
    if (!userId) return null;
    try {
      const scope = await loadScope(tx, scopeId);
      const personal = isPersonalLike(scope.facts);
      if (personal && (readers.length !== 1 || personalOwnerOf(scope.facts) !== userId)) return null;
      const ids = new Set(await files.readableFileIds(tx, userId, scopeId));
      for (const viewer of readers.slice(1)) {
        const next = new Set(await files.readableFileIds(tx, viewer, scopeId));
        for (const id of ids) if (!next.has(id)) ids.delete(id);
      }
      if (noteId && !ids.has(noteId)) return null;
      const references = await tx
        .select({ id: memoryFiles.id, path: memoryFiles.path })
        .from(memoryFiles)
        .where(
          and(
            eq(memoryFiles.scopeId, scopeId),
            inArray(memoryFiles.id, noteId ? [noteId] : [...ids]),
            isNull(memoryFiles.deletedAt),
          ),
        );
      const visible = references.filter((row) => !protectedWorkspaceNote(row.path)).map((row) => row.id);
      if (!noteId) return { ids: visible, personal, note: null };
      if (!visible.includes(noteId)) return null;
      const note = await files.readFile(tx, { kind: "user", userId }, { fileId: noteId });
      return note.scopeId === scopeId && !protectedWorkspaceNote(note.path)
        ? { ids: visible, personal, note }
        : null;
    } catch (error) {
      if (error instanceof HttpError && error.statusCode < 500) return null;
      throw error;
    }
  };
}

/** Resolve a typed ID inside this tenant only. The caller must still check the target and folder. */
export async function workspaceNoteScope(tx: Tx, fileId: string) {
  const [row] = await tx
    .select({ scopeId: memoryFiles.scopeId })
    .from(memoryFiles)
    .where(and(eq(memoryFiles.id, fileId), isNull(memoryFiles.deletedAt)));
  return row?.scopeId ?? null;
}
