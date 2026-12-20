import { FILE_SHARE_LIMITS, SavedFolder, type ShareFolderContents } from "@ocw/contracts";
import { savedFiles, savedFolders, type Tx, tenantOf } from "@ocw/db";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { conflict, HttpError } from "../../lib/errors";
import type { FilesRouteCtx } from "./index";
import { fileNotFound, lockSaved } from "./saved";
import { decideShareSource } from "./share-sources";

const fields = { id: savedFolders.id, path: savedFolders.path, generation: savedFolders.generation };
function writer(tx: Tx) {
  const { userId } = tenantOf(tx);
  if (!userId) throw fileNotFound();
  return userId;
}
const live = (owner: string) => and(eq(savedFolders.ownerId, owner), isNull(savedFolders.retiredAt));
export const smaller = () => conflict("Choose a smaller group or folder to review.", "share_too_large");
export const selectionChanged = () =>
  conflict("The file or audience changed. Review access again.", "share_changed");

/** The only place paths are exposed is this owner's picker. Later operations take an ID and generation. */
export async function shareFolders(tx: Tx) {
  const folders = await tx
    .select(fields)
    .from(savedFolders)
    .where(live(writer(tx)))
    .orderBy(asc(savedFolders.path), asc(savedFolders.id));
  return { folders };
}
// Both callers hold lockSaved for the issuer. Folder rows are derived, read-only
// metadata. The final grant also checks the exact live folder generation.
export async function liveFolder(tx: Tx, id: string) {
  const [folder] = await tx
    .select(fields)
    .from(savedFolders)
    .where(and(live(writer(tx)), eq(savedFolders.id, id)));
  if (!folder?.path || !SavedFolder.safeParse(folder.path).success) throw fileNotFound();
  return folder;
}
export async function folderAncestry(tx: Tx, folder: string) {
  if (!folder) return [];
  if (!SavedFolder.safeParse(folder).success) throw fileNotFound();
  const [row] = await tx
    .select({ ancestors: savedFolders.ancestors, id: savedFolders.id })
    .from(savedFolders)
    .where(and(live(writer(tx)), eq(savedFolders.path, folder)));
  if (!row || row.ancestors.length + 1 !== folder.split("/").length - 1) throw fileNotFound();
  return [...row.ancestors, row.id];
}
export async function shareFolderContents(
  ctx: FilesRouteCtx,
  tx: Tx,
  id: string,
): Promise<ShareFolderContents> {
  const owner = writer(tx);
  await lockSaved(tx, owner);
  const folder = await liveFolder(tx, id);
  // The root ends at a validated slash. “Work/” can never match “Workshop/”.
  const rows = await tx
    .select({ id: savedFiles.id })
    .from(savedFiles)
    .where(and(eq(savedFiles.ownerUserId, owner), sql`starts_with(${savedFiles.folder},${folder.path})`))
    .orderBy(asc(savedFiles.folder), asc(savedFiles.name), asc(savedFiles.id))
    .limit(FILE_SHARE_LIMITS.items + 1);
  if (rows.length > FILE_SHARE_LIMITS.items) throw smaller();
  const items: ShareFolderContents["items"] = [];
  for (const row of rows) {
    try {
      const source = await decideShareSource(ctx, tx, { root: "saved", savedFileId: row.id });
      if (source.folder === undefined || !(await folderAncestry(tx, source.folder)).includes(folder.id))
        continue;
      items.push({
        ...source.item,
        relativeFolder: source.folder.slice(folder.path.length),
        canEdit: source.canEdit,
      });
    } catch (error) {
      if (!(error instanceof HttpError && error.statusCode === 404)) throw error;
    }
  }
  return { folder, items, restricted: items.length !== rows.length };
}
