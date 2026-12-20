import { type Tx, tenantOf } from "@ocw/db";
import { bindExportSource } from "../../lib/export-origin";
import { type ConversationAccess, privateExportParent } from "../chat";
import { shareableAttachment } from "./shareable";
import { attachmentKey } from "./storage";

/** Never fetch bytes here. The candidate must have been uploaded directly by
 * this person in their own private chat. Only the original can be inspected. */
export async function ownedUploadExport(tx: Tx, access: ConversationAccess, id: string, pin = false) {
  const { userId, organizationId } = tenantOf(tx);
  if (!userId) return null;
  const source = await shareableAttachment(tx, access, userId, id, []);
  if (!source?.file.contentType || !source.digest) return null;
  const { file } = source;
  if (file.organizationId !== organizationId || file.scanStatus !== "not_scanned" || file.hasRenditions)
    return null;
  const parent = await privateExportParent(tx, access, file.conversationId, pin);
  if (!parent) return null;
  const key = attachmentKey(organizationId, file.conversationId, id, "original");
  return bindExportSource(
    tx,
    {
      sourceId: id,
      sourceKind: "attachment",
      revision: 1,
      label: file.filename,
      entries: [
        {
          name: file.filename,
          type: source.file.contentType,
          bytes: file.sizeBytes,
          digest: source.digest,
          location: { kind: "object", key },
        },
      ],
    },
    {
      revision: [source.stamp, file.declaredType],
      origin: [source.messageId, file.uploaderId, file.conversationId],
      rights: parent,
    },
  );
}
