import { randomUUID } from "node:crypto";
import {
  canonicalJson,
  detectSensitive,
  FILE_LIMITS,
  type FileShareSelection,
  hasBlockingFinding,
  PUBLIC_FILE_LIMITS,
  type PublicFileConfirmation,
  PublicFileDisclosure,
  PublicFileIssued,
  PublicFileLink,
  PublicFileOffer,
  type PublicFileRequest,
  PublicFileToken,
  ReviewDigest,
} from "@ocw/contracts";
import { fileShareReviews, type Tx, tenantOf } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import { randomToken, safeEqual, sha256Hex } from "../../lib/crypto";
import { HttpError } from "../../lib/errors";
import { flushShareChanges } from "../../lib/share-changes";
import { sharePrincipals } from "../organization";
import type { FilesRouteCtx } from "./index";
import { publicPolicy, publicSiteDigest } from "./public-policy";
import { fileNotFound } from "./saved";
import { lockFileReview, shareDeadline } from "./share-grants";
import { shareSelection } from "./share-selection";
import { selectionChanged, smaller } from "./shared-folders";
export const publicTokenDigest = (token: string) => sha256Hex(`ocw.public-file.v1\0${token}`);
const timestamp = (value: unknown) => (value instanceof Date ? value : new Date(String(value))).toISOString();
const expiry = (createdAt: string, hours: number) =>
  new Date(Date.parse(createdAt) + hours * 3600000).toISOString();

/** The owner writer recorded the content scan in the immutable version's
 * provenance. A copy, uploaded parent or outside editor never passes that test. */
async function publicSet(ctx: FilesRouteCtx, tx: Tx, selection: FileShareSelection) {
  const { userId } = tenantOf(tx);
  if (!userId || !(await sharePrincipals(ctx.core, tx, userId, [])).allowed) throw fileNotFound();
  const policy = await publicPolicy(ctx, tx);
  if (!policy.origin || !policy.enabled) throw fileNotFound();
  const { approved, folder } = await shareSelection(ctx, tx, selection, [], "viewer");
  if (
    approved.length > PUBLIC_FILE_LIMITS.items ||
    approved.reduce((total, s) => total + s.item.bytes, 0) > PUBLIC_FILE_LIMITS.bytes
  )
    throw smaller();
  for (const s of approved) {
    if (
      s.ref.root !== "saved" ||
      s.uploadId ||
      !s.canEdit ||
      s.item.bytes > FILE_LIMITS.textEditMaxBytes ||
      hasBlockingFinding(detectSensitive(`${s.folder ?? ""}${s.item.name}`).findings)
    )
      throw fileNotFound();
  }
  return { approved, folder, policy: { ...policy, origin: policy.origin } };
}

export async function publicOffer(ctx: FilesRouteCtx, tx: Tx, selection: FileShareSelection) {
  const { policy } = await publicSet(ctx, tx, selection);
  return PublicFileOffer.parse({ policyRevision: policy.revision, maxHours: policy.maxHours });
}

async function publicProjection(ctx: FilesRouteCtx, tx: Tx, request: PublicFileRequest) {
  const { approved, folder, policy } = await publicSet(ctx, tx, request.selection);
  if (policy.revision !== request.policyRevision || request.hours > policy.maxHours) throw selectionChanged();
  const site = publicSiteDigest(policy.origin);
  const selection = JSON.stringify({
    folderId: folder?.id ?? null,
    generation: folder?.generation ?? null,
    items: approved
      .map(({ item, stamp, digest }) => ({
        id: item.id,
        version: item.version,
        bytes: item.bytes,
        digest,
        stamp,
      }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  });
  const audience = JSON.stringify({
    revision: policy.revision,
    hours: request.hours,
    site,
    audience: "anyone",
    scope: "authored_saved",
  });
  const [row] = (
    await tx.execute(sql`select app.share_review_digest(${selection}::jsonb) as files,
  app.share_review_digest(${audience}::jsonb) as audience`)
  ).rows;
  const facts = {
    selectionDigest: ReviewDigest.parse(row?.files),
    audienceDigest: ReviewDigest.parse(row?.audience),
  };
  return { items: approved.map((s) => s.item), origin: policy.origin, selection, site, facts };
}
export async function previewPublicFileLink(
  ctx: FilesRouteCtx,
  tx: Tx,
  request: PublicFileRequest,
  id: string,
) {
  const session = await lockFileReview(tx);
  const { items, facts } = await publicProjection(ctx, tx, request);
  const row = { id, ...session, ...facts, ...(await shareDeadline(tx)), scope: "public" as const };
  const commitment = sha256Hex(canonicalJson(["ocw.public-disclosure.v1", row]));
  await tx.insert(fileShareReviews).values({ ...row, commitment });
  return PublicFileDisclosure.parse({
    request,
    items,
    expiresAt: expiry(row.createdAt, request.hours),
    receipt: { receiptId: id, commitment, expiresAt: row.expiresAt },
  });
}
export async function listPublicFiles(ctx: FilesRouteCtx, tx: Tx, linkId?: string) {
  const origin = ctx.core.env.OCW_PUBLIC_FILE_ORIGIN;
  const site = origin ? publicSiteDigest(origin) : null;
  const rows = await tx.execute(sql`select * from app.owner_public_files(${site},${linkId ?? null})`);
  return {
    links: rows.rows.map((r) =>
      PublicFileLink.parse({
        linkId: r.link_id,
        createdAt: timestamp(r.created_at),
        expiresAt: timestamp(r.expires_at),
        state: r.state,
        items: r.items,
      }),
    ),
  };
}
export async function issuePublicFileLink(ctx: FilesRouteCtx, tx: Tx, input: PublicFileConfirmation) {
  const { ownerId, sessionId, revision } = await lockFileReview(tx);
  const { receiptId, commitment, allowAnyone, ...request } = input;
  const [row] = await tx
    .select()
    .from(fileShareReviews)
    .where(
      and(
        eq(fileShareReviews.id, receiptId),
        eq(fileShareReviews.ownerId, ownerId),
        eq(fileShareReviews.sessionId, sessionId),
        eq(fileShareReviews.scope, "public"),
      ),
    );
  if (!allowAnyone || !row || !safeEqual(commitment, row.commitment)) throw fileNotFound();
  if (row.consumedAt || row.revision !== revision) throw selectionChanged();
  const { facts, origin, site, selection } = await publicProjection(ctx, tx, request).catch((e) => {
    if (e instanceof HttpError && [403, 404, 409].includes(e.statusCode)) throw selectionChanged();
    throw e;
  });
  if (
    !safeEqual(row.selectionDigest, facts.selectionDigest) ||
    !safeEqual(row.audienceDigest, facts.audienceDigest)
  )
    throw selectionChanged();
  const token = PublicFileToken.parse(`pf1.${randomToken(32)}`);
  const digest = publicTokenDigest(token),
    id = randomUUID();
  const [result] = (
    await tx.execute(sql`select app.issue_public_file(${receiptId},${commitment},${selection}::jsonb,
  ${request.policyRevision},${request.hours},${site},${id},${digest}) as issued`)
  ).rows;
  if (result?.issued === 0)
    throw new HttpError(
      429,
      "public_link_limit",
      "Revoke an active link or wait before creating another link.",
    );
  if (!result?.issued) throw selectionChanged();
  const [link] = (await listPublicFiles(ctx, tx, id)).links;
  if (link?.state !== "active" || link.expiresAt !== expiry(row.createdAt, request.hours))
    throw selectionChanged();
  return PublicFileIssued.parse({ link, origin, token });
}
export async function revokePublicFileLink(ctx: FilesRouteCtx, tx: Tx, id: string) {
  await lockFileReview(tx);
  if ((await tx.execute(sql`select app.revoke_public_file(${id}) as retired`)).rows[0]?.retired !== true)
    throw fileNotFound();
  await flushShareChanges(tx, ctx.core.realtime);
  return { ok: true as const };
}
