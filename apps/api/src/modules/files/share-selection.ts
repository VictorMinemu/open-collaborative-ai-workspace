import { FILE_SHARE_LIMITS, type FileShareRole, type FileShareSelection } from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import type { FilesRouteCtx } from "./index";
import { fileNotFound, lockSaved } from "./saved";
import { decideShareSource, type ShareSource } from "./share-sources";
import { folderAncestry, liveFolder, selectionChanged, smaller } from "./shared-folders";

/** An approved folder is a finite selection. Never enumerate descendants on behalf of a receipt. */
export async function shareSelection(
  ctx: FilesRouteCtx,
  tx: Tx,
  selection: FileShareSelection,
  readers: readonly string[],
  role: FileShareRole,
) {
  const owner = tenantOf(tx).userId;
  if (!owner) throw fileNotFound();
  const requested =
    selection.kind === "file"
      ? [selection]
      : selection.items.map(({ savedFileId, version }) => ({
          ref: { root: "saved" as const, savedFileId },
          version,
        }));
  if (!requested.length) throw fileNotFound();
  if (
    requested.length > FILE_SHARE_LIMITS.items ||
    readers.length * requested.length > FILE_SHARE_LIMITS.edges
  )
    throw smaller();
  if (selection.kind === "folder" || selection.ref.root === "saved") await lockSaved(tx, owner);
  const folder = selection.kind === "folder" ? await liveFolder(tx, selection.folderId) : null;
  if (folder && selection.kind === "folder" && folder.generation !== selection.generation)
    throw selectionChanged();
  const approved: ShareSource[] = [];
  for (const { ref, version } of requested) {
    const source = await decideShareSource(ctx, tx, ref, readers);
    if (source.item.version !== version) throw selectionChanged();
    if (role === "editor" && !source.canEdit) throw fileNotFound();
    if (source.folder !== undefined) source.ancestry = await folderAncestry(tx, source.folder);
    if (folder) {
      if (!source.ancestry.includes(folder.id) || !source.folder?.startsWith(folder.path))
        throw fileNotFound();
      source.item.relativeFolder = source.folder.slice(folder.path.length);
    }
    approved.push(source);
  }
  return { approved, folder };
}
