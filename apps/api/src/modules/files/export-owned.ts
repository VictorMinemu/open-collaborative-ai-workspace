import { Id } from "@ocw/contracts";
import { savedFiles, type Tx, tenantOf } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import { bindExportSource } from "../../lib/export-origin";
import { savedKey } from "./saved";
import { authoredSavedVersion } from "./saved-provenance";

/** Saved text edited or restored by the owner still needs its exact positive
 * authorship proof. A copy of an upload is not a second original. */
export async function ownedSavedExport(tx: Tx, id: string, pin = false) {
  const { userId, organizationId } = tenantOf(tx);
  if (!userId) return null;
  const query = tx
    .select({ file: savedFiles, stamp: sql<string>`xmin::text` })
    .from(savedFiles)
    .where(
      and(
        eq(savedFiles.id, id),
        eq(savedFiles.ownerUserId, userId),
        eq(savedFiles.organizationId, organizationId),
      ),
    );
  const [result] = await (pin ? query.for("share") : query);
  if (!result) return null;
  const { file, stamp } = result;
  const proof = await authoredSavedVersion(tx, file);
  if (!proof) return null;
  const key = savedKey(organizationId, userId, id, file.version);
  if (
    file.version === 1
      ? file.objectKey !== key
      : !file.objectKey.startsWith(`${key}-`) || !Id.safeParse(file.objectKey.slice(key.length + 1)).success
  )
    return null;
  return bindExportSource(
    tx,
    {
      sourceId: id,
      sourceKind: "saved",
      revision: file.version,
      label: file.name,
      entries: [
        {
          name: file.name,
          type: file.contentType,
          bytes: file.sizeBytes,
          digest: file.sha256,
          location: { kind: "object", key: file.objectKey },
        },
      ],
    },
    {
      revision: [stamp, file.objectKey],
      origin: [proof.origin, proof.authorId, proof.editorId, proof.trusted],
      rights: [file.ownerUserId, file.folder],
    },
  );
}
