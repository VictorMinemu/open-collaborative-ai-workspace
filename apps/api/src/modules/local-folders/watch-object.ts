import { FOLDER_LIMITS as L } from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import type { FolderServices } from "./grants";

/** A transaction-minted key per physical upload. The job retains just enough
 * information to reap that key if the entire tenant subsequently disappears. */
export async function watchFolderObject(
  tx: Tx,
  s: FolderServices,
  preparationId: string,
  objectId: string,
  when = Date.now() + L.claimMs,
) {
  const { organizationId, userId: ownerId } = tenantOf(tx);
  if (!ownerId) throw Error("Missing folder owner");
  return s.core.jobs.sendInTx(
    tx,
    "local_folder.sweep",
    { organizationId, ownerId, preparationId, objectId },
    { startAfter: new Date(when) },
  );
}
