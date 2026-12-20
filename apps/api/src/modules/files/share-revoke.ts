import {
  type FileShareAccess,
  type FileShareAccessRequest,
  type FileShareRevoke,
  type FileShareSubject,
  ReviewRevision,
} from "@ocw/contracts";
import { fileShareEdges, fileShareGrants, fileShareItems, type Tx, tenantOf } from "@ocw/db";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { flushShareChanges } from "../../lib/share-changes";
import { queueSharedIndex } from "../../lib/shared-index-events";
import type { FilesRouteCtx } from "./index";
import { fileNotFound } from "./saved";
import { shareChoices } from "./share-audience";
import { lockFileReview } from "./share-grants";
import { selectionChanged } from "./shared-folders";

/** Withdrawal requires only the active issuer and this exact grant. It never needs a new source grant. */
export async function reduceShare(ctx: FilesRouteCtx, tx: Tx, request: FileShareRevoke, narrow: boolean) {
  await lockFileReview(tx);
  const { grantId, revision } = request;
  const [out] = (
    await tx.execute(sql`select app.reduce_file_share(${grantId},${revision},${narrow}) as revision`)
  ).rows;
  if (out?.revision === null) throw fileNotFound();
  if (!out?.revision) throw selectionChanged();
  await flushShareChanges(tx, ctx.core.realtime);
  if (narrow) await queueSharedIndex(ctx.core, tx, { grantId });
  return { grantId, revision: ReviewRevision.parse(out.revision) };
}

export async function fileAccess(
  ctx: FilesRouteCtx,
  tx: Tx,
  request: FileShareAccessRequest,
): Promise<FileShareAccess> {
  const owner = tenantOf(tx).userId;
  if (!owner) throw fileNotFound();
  const g = fileShareGrants,
    i = fileShareItems,
    e = fileShareEdges;
  const binding = () => {
    if ("folderId" in request) return eq(g.folderId, request.folderId);
    const ref = request.ref;
    if (ref.root === "saved") return eq(i.savedFileId, ref.savedFileId);
    if (ref.root === "memory") return eq(i.memoryFileId, ref.fileId);
    if (ref.root === "attachment") return eq(i.attachmentId, ref.attachmentId);
    throw fileNotFound();
  };
  const paths = await tx
    .selectDistinct({
      grantId: g.id,
      revision: g.revision,
      personId: g.personId,
      teamId: g.teamId,
      channelId: g.channelId,
      kind: g.subjectKind,
      role: g.role,
      readerId: e.readerId,
    })
    .from(g)
    .innerJoin(i, eq(i.grantId, g.id))
    .innerJoin(e, eq(e.itemId, i.id))
    .where(
      and(eq(g.ownerId, owner), binding(), isNull(g.revokedAt), isNull(i.retiredAt), isNull(e.removedAt)),
    )
    .orderBy(asc(g.id), asc(e.readerId));
  const choices = await shareChoices(ctx, tx);
  const byGrant = new Map<string, FileShareAccess["grants"][number]>();
  const byReader = new Map<string, FileShareAccess["readers"][number]>();
  const people = new Map(choices.people.map((person) => [person.id, person]));
  for (const { grantId, revision, kind, personId, teamId, channelId, role, readerId } of paths) {
    const id = personId ?? teamId ?? channelId;
    if (!id) continue;
    const subject: FileShareSubject = { kind, id };
    const labels = kind === "team" ? choices.teams : kind === "channel" ? choices.channels : choices.people;
    const label = labels.find((person) => person.id === id);
    byGrant.set(grantId, {
      grantId,
      revision,
      subject,
      role,
      subjectName: label?.name ?? "Restricted audience",
      ...(label?.detail && { subjectDetail: label.detail }),
    });
    const person = people.get(readerId);
    if (!person) continue;
    const current = byReader.get(readerId) ?? { ...person, via: [] };
    current.via.push(grantId);
    byReader.set(readerId, current);
  }
  return { grants: [...byGrant.values()], readers: [...byReader.values()] };
}
