import {
  canonicalJson,
  type FileShareConfirm,
  type FileShareRequest,
  FileShareReview,
  Id,
  ReviewDigest,
} from "@ocw/contracts";
import { fileShareReviews, type Tx, tenantOf } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import { safeEqual, sha256Hex } from "../../lib/crypto";
import { HttpError } from "../../lib/errors";
import { flushShareChanges } from "../../lib/share-changes";
import { queueSharedIndex } from "../../lib/shared-index-events";
import { lockDelegationEpoch } from "../organization";
import type { FilesRouteCtx } from "./index";
import { fileNotFound } from "./saved";
import { approvedAudience } from "./share-audience";
import { shareSelection } from "./share-selection";
import { selectionChanged } from "./shared-folders";

export async function lockFileReview(tx: Tx) {
  const { organizationId, userId, sessionId } = tenantOf(tx);
  if (
    !userId ||
    !sessionId ||
    (await tx.execute(sql`select app.lock_review_session() as live`)).rows[0]?.live !== true
  )
    throw fileNotFound();
  const revision = await lockDelegationEpoch(tx);
  return { organizationId, ownerId: userId, sessionId, revision };
}
export async function shareDeadline(tx: Tx) {
  const clock = await tx.execute(sql`select floor(extract(epoch from clock_timestamp())*1000)::bigint as ms`);
  const now = Number(clock.rows[0]?.ms);
  return { createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 300000).toISOString() };
}

async function project(ctx: FilesRouteCtx, tx: Tx, request: FileShareRequest) {
  const owner = tenantOf(tx).userId;
  if (!owner) throw fileNotFound();
  const { subjectName, subjectDetail, members, readers } = await approvedAudience(ctx, tx, request.subject);
  const ids = readers.map((r) => r.id);
  await lockDelegationEpoch(tx, [owner, ...ids]);
  const { approved, folder } = await shareSelection(ctx, tx, request.selection, ids, request.role);
  const audience = JSON.stringify({ ...request.subject, role: request.role, members });
  const selection = JSON.stringify({
    folderId: folder?.id ?? null,
    generation: folder?.generation ?? null,
    items: approved.map(
      ({ ref, item, digest, stamp, ancestry, memoryScopeId, conversationId, uploadId }) => ({
        root: ref.root,
        id: item.id,
        version: item.version,
        digest,
        stamp,
        ancestry,
        relative: item.relativeFolder ?? "",
        scope: memoryScopeId ?? null,
        conversation: conversationId ?? null,
        upload: uploadId ?? null,
      }),
    ),
  });
  const [hashes] = (
    await tx.execute(sql`select app.share_review_digest(${selection}::jsonb) as selection,
    app.share_review_digest(${audience}::jsonb) as audience`)
  ).rows;
  const facts = {
    selectionDigest: ReviewDigest.parse(hashes?.selection),
    audienceDigest: ReviewDigest.parse(hashes?.audience),
  };
  return {
    subjectName,
    subjectDetail,
    readers,
    items: approved.map((x) => x.item),
    selection,
    audience,
    facts,
  };
}

export async function previewShare(ctx: FilesRouteCtx, tx: Tx, request: FileShareRequest, id: string) {
  const session = await lockFileReview(tx);
  const { subjectName, subjectDetail, readers, items, facts } = await project(ctx, tx, request);
  const row = { id, ...session, ...facts, ...(await shareDeadline(tx)), scope: "internal" as const };
  const commitment = sha256Hex(canonicalJson(["ocw.share.v1", row]));
  await tx.insert(fileShareReviews).values({ ...row, commitment });
  return FileShareReview.parse({
    request,
    subjectName,
    ...(subjectDetail && { subjectDetail }),
    readers,
    items,
    receipt: { receiptId: id, commitment, expiresAt: row.expiresAt },
  });
}

export async function confirmShare(ctx: FilesRouteCtx, tx: Tx, input: FileShareConfirm) {
  const session = await lockFileReview(tx);
  const { receiptId, commitment, ...request } = input;
  // The issuer may read this immutable receipt. commit_file_share owns the
  // lock and compare-and-set, so the application needs no UPDATE privilege.
  const [row] = await tx
    .select()
    .from(fileShareReviews)
    .where(
      and(
        eq(fileShareReviews.id, receiptId),
        eq(fileShareReviews.ownerId, session.ownerId),
        eq(fileShareReviews.scope, "internal"),
        eq(fileShareReviews.sessionId, session.sessionId),
      ),
    );
  if (!row || !safeEqual(row.commitment, commitment)) throw fileNotFound();
  if (row.consumedAt || row.revision !== session.revision) throw selectionChanged();
  const { facts, selection, audience } = await project(ctx, tx, request).catch((error) => {
    if (error instanceof HttpError && [403, 404, 409].includes(error.statusCode)) throw selectionChanged();
    throw error;
  });
  if (
    !safeEqual(facts.selectionDigest, row.selectionDigest) ||
    !safeEqual(facts.audienceDigest, row.audienceDigest)
  )
    throw selectionChanged();
  const [result] = (
    await tx.execute(
      sql`select app.commit_file_share(${receiptId},${commitment},${selection}::jsonb,${audience}::jsonb) as id`,
    )
  ).rows;
  if (!result?.id) throw selectionChanged();
  await flushShareChanges(tx, ctx.core.realtime);
  const grantId = Id.parse(result.id);
  await queueSharedIndex(ctx.core, tx, { grantId });
  return { grantId, revision: 1 };
}
