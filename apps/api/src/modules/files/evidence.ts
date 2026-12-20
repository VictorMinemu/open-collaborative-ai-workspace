import type { EvidenceView } from "@ocw/contracts";
import {
  attachments as A,
  savedFiles as F,
  messages as M,
  messageFileRefs as R,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import type { Core } from "../../core";

/** Only stable-ID files with a live chat anchor can be evidence. Do not fetch
 * bytes or resolve a path. Readers outside the owner's private chat cannot
 * use a personal reference, even if someone copied the file into that chat. */
export async function evidenceFile(
  tx: Tx,
  core: Core,
  p: { id: string; version: string; conversationId: string; privateOwner: boolean },
): Promise<EvidenceView | null> {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId || !core.fileRefs) return null;
  if (p.privateOwner) {
    const [row] = await tx
      .select({ version: F.version })
      .from(F)
      .innerJoin(R, and(eq(R.savedFileId, F.id), eq(R.root, "saved"), eq(R.createdBy, userId)))
      .innerJoin(M, and(eq(R.messageId, M.id), eq(R.conversationId, M.conversationId), isNull(M.deletedAt)))
      .where(and(eq(F.id, p.id), eq(F.ownerUserId, userId), eq(R.conversationId, p.conversationId)))
      .for("share");
    if (row) {
      if (String(row.version) !== p.version) return null;
      const d = await core.fileRefs.describe(
        { organizationId, userId },
        { root: "saved", savedFileId: p.id },
      );
      return d?.version === p.version
        ? { label: "Saved file", link: { kind: "file", id: p.id, root: "saved" } }
        : null;
    }
  }
  const [row] = await tx
    .select({ sha: A.sha256 })
    .from(A)
    .innerJoin(M, and(eq(A.messageId, M.id), eq(A.conversationId, M.conversationId), isNull(M.deletedAt)))
    .where(
      and(eq(A.id, p.id), eq(A.conversationId, p.conversationId), isNull(A.deletedAt), isNotNull(A.sha256)),
    )
    .for("share");
  if (!row || row.sha !== p.version) return null;
  const d = await core.fileRefs.describe(
    { organizationId, userId },
    { root: "attachment", attachmentId: p.id },
  );
  return d?.version === p.version
    ? { label: "Attachment", link: { kind: "file", id: p.id, root: "attachment" } }
    : null;
}
