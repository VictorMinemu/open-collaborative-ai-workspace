import { randomUUID } from "node:crypto";
import { canonicalJson } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import { type ApplyResult, type ApprovalRow, actionHash } from "../approval";
import { activeActor, lockApp } from "./access";
import { appAudit, type MiniApps, stale } from "./context";
import { recheckMiniAppImpact, reviewRow } from "./impact";
import { invalidateMiniAppMounts, lockIssuance } from "./invalidations";
import { requirePublicPolicy } from "./public-policy";
import { miniAppHashInput } from "./release-hash";

export async function freshRelease(tx: Tx, ctx: MiniApps, id: string) {
  const initial = await reviewRow(tx, id);
  await lockIssuance(tx);
  await lockApp(tx, initial.appId);
  return recheckMiniAppImpact(tx, ctx, id);
}

/** The approval service already owns the authorization, source and announcement locks. This
 * transaction is its server_apply savepoint. A failed write or audit must discard every change. */
export async function applyMiniAppRelease(
  tx: Tx,
  ctx: MiniApps,
  row: ApprovalRow,
  actor: string,
  commitment: string,
): Promise<ApplyResult> {
  try {
    if (
      row.mode !== "server_apply" ||
      row.status !== "approved" ||
      !row.consumedAt ||
      row.decidedBy !== actor ||
      row.requestedByAgentId ||
      row.eventId ||
      row.cardMessageId ||
      actor === row.requestedForUserId
    )
      throw stale();
    const { review, projection } = await freshRelease(tx, ctx, row.resourceId);
    await activeActor(tx, ctx, { userId: actor }, "publish");
    if (
      review.approvalId !== row.id ||
      review.status !== "pending" ||
      review.requestedBy !== row.requestedForUserId ||
      row.kind !== "mini_app." + review.kind ||
      !review.reviewers.includes(actor) ||
      actionHash(row.kind, miniAppHashInput(review, commitment)) !== row.actionHash
    )
      throw stale();
    if (review.kind === "public") {
      if (!projection || !review.baseReleaseId) throw stale();
      const policy = await requirePublicPolicy(tx, ctx);
      const materialized = await tx.execute<{ saved: boolean }>(sql`
        select app.approve_mini_app_public(${review.id}::uuid,${row.actionHash},${commitment},${policy.hash},${canonicalJson(projection)}) as saved
      `);
      if (!materialized.rows[0]?.saved) throw stale();
      await appAudit(tx, ctx, { userId: actor }, "public_approved", review.appId, {
        releaseId: review.baseReleaseId,
        approvalId: row.id,
      });
      return { ok: true };
    }
    const releaseId = randomUUID(),
      { appId } = review;
    const result = await tx.execute<{ activated: boolean }>(sql`
      select app.activate_mini_app_release(${review.id}::uuid,${row.actionHash},${commitment},${releaseId}::uuid) as activated
    `);
    if (!result.rows[0]?.activated) throw stale();
    await invalidateMiniAppMounts(tx, ctx, { appId });
    const event =
      review.kind === "publish" ? "published" : review.kind === "migration" ? "migrated" : "recovered";
    await appAudit(tx, ctx, { userId: actor }, event, appId, {
      releaseId,
      approvalId: row.id,
      versionId: review.versionId,
    });
    return { ok: true };
  } catch {
    return { ok: false, code: "mini_app_review_again" };
  }
}
