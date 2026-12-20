import { randomBytes } from "node:crypto";
import { Id, PersonalExportReceipt } from "@ocw/contracts";
import { type TenantCtx, type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import { auditedChange, reviewEvent } from "../../lib/delegation-boundary";
import { conflict, HttpError, notFound } from "../../lib/errors";
import { exportDigest } from "../../lib/export-origin";
import { changed, type ExportContext, requireLiveOwner } from "./context";
import type { ExportRow } from "./inventory";
import { ExportPart } from "./part-store";
import { currentExport, lockExport } from "./request";

type Action = "personal_export.issue" | "personal_export.download";
/** Random 256 bits, hashed together with a purpose-specific binding.
 * No receipt or digest is carried in a log, URL, audit record or queue. */
function receiptDigest(job: ExportRow, receipt: string) {
  return exportDigest([
    "ocw.personal-export.download.v1",
    job.organizationId,
    job.ownerId,
    job.sessionId,
    job.id,
    job.generationId,
    job.selectionDigest,
    receipt,
  ]);
}

async function authorized<T>(
  ctx: ExportContext,
  actor: TenantCtx,
  id: string,
  action: Action,
  operation: (tx: Tx, job: ExportRow) => Promise<T>,
) {
  const event = reviewEvent(action, { resourceId: id });
  const response = await auditedChange(ctx.core, actor, event, async (tx) => {
    await requireLiveOwner(ctx, tx);
    const locked = await lockExport(tx, id);
    if (!locked || locked.sessionId !== tenantOf(tx).sessionId) throw notFound();
    const current = await currentExport(ctx, tx, locked);
    if (current.status !== "ready") {
      // Commit the invalidation and its cleanup records before declining access.
      await ctx.core.audit.record(tx, { ...event, result: "denied" });
      return null;
    }
    const result = await operation(tx, current);
    await ctx.core.audit.record(tx, {
      ...event,
      metadata: { ...event.metadata, stage: action === "personal_export.issue" ? "issued" : "claimed" },
    });
    return result;
  });
  if (!response) throw changed();
  return response;
}

export function issueReceipt(ctx: ExportContext, actor: TenantCtx, id: string) {
  return authorized(ctx, actor, id, "personal_export.issue", async (tx, job) => {
    const receipt = `px1.${randomBytes(32).toString("base64url")}`;
    const digest = receiptDigest(job, receipt);
    const [issued] = (
      await tx.execute(
        sql`select * from app.export_receipt_issue(${id},${job.generationId},${job.selectionDigest},${digest})`,
      )
    ).rows;
    if (issued?.result === "rate")
      throw new HttpError(429, "export_rate", "Wait a minute before requesting another download.");
    if (issued?.result === "active") throw conflict("A download is already in progress.", "export_stream");
    if (
      issued?.result !== "issued" ||
      (!(issued.ends_at instanceof Date) && typeof issued.ends_at !== "string")
    )
      throw changed();
    return PersonalExportReceipt.parse({ receipt, expiresAt: new Date(issued.ends_at).toISOString() });
  });
}
export function claimDownload(ctx: ExportContext, actor: TenantCtx, id: string, receipt: string) {
  return authorized(ctx, actor, id, "personal_export.download", async (tx, job) => {
    const digest = receiptDigest(job, receipt);
    const [result] = (
      await tx.execute(
        sql`select app.claim_export_download(${id},${job.generationId},${job.selectionDigest},${digest}) as claim`,
      )
    ).rows;
    if (!result?.claim || !job.archiveDigest || !job.bytes || !job.publishedAttemptId) throw notFound();
    return {
      organizationId: job.organizationId,
      exportId: id,
      generationId: job.generationId,
      claimId: Id.parse(result.claim),
      selectionDigest: job.selectionDigest,
      attemptId: job.publishedAttemptId,
      digest: job.archiveDigest,
      bytes: job.bytes,
    };
  });
}
export type DownloadClaim = Awaited<ReturnType<typeof claimDownload>>;

async function stage(
  tx: Tx,
  ctx: ExportContext,
  claim: DownloadClaim,
  name: "started" | "completed" | "failed" | "disconnected",
) {
  const { exportId, generationId, claimId } = claim;
  const [row] = (
    await tx.execute(
      sql`select app.export_download_stage(${exportId},${generationId},${claimId},${name}) as ok`,
    )
  ).rows;
  if (!row?.ok) return false;
  const event = reviewEvent("personal_export.download", { resourceId: exportId });
  await ctx.core.audit.record(tx, {
    ...event,
    metadata: { ...event.metadata, stage: name },
    result: name === "started" || name === "completed" ? "success" : "error",
  });
  return true;
}
export async function authorizePart(
  ctx: ExportContext,
  actor: TenantCtx,
  claim: DownloadClaim,
  partNo: number,
  start = false,
) {
  const { organizationId, exportId, generationId, attemptId, claimId } = claim;
  const part = await ctx.core.db.withTenant(actor, async (tx) => {
    await requireLiveOwner(ctx, tx);
    const locked = await lockExport(tx, exportId);
    if (
      !locked ||
      locked.sessionId !== actor.sessionId ||
      locked.selectionDigest !== claim.selectionDigest ||
      locked.publishedAttemptId !== attemptId
    )
      throw notFound();
    const job = await currentExport(ctx, tx, locked);
    if (job.status !== "ready") return null;
    const [row] = (
      await tx.execute(
        sql`select * from app.export_download_part(${exportId},${generationId},${claimId},${partNo})`,
      )
    ).rows;
    if (!row || row.attempt_id !== attemptId) return null;
    if (start && !(await stage(tx, ctx, claim, "started"))) return null;
    return ExportPart.parse({
      organizationId,
      exportId,
      generationId,
      attemptId,
      partNo,
      partId: row.part_id,
      bytes: row.part_bytes,
      digest: row.part_digest,
    });
  });
  if (!part) throw changed();
  return part;
}

export async function endDownload(
  ctx: ExportContext,
  actor: TenantCtx,
  claim: DownloadClaim,
  outcome: "completed" | "failed" | "disconnected",
) {
  await ctx.core.db.withTenant(actor, async (tx) => {
    if (!(await stage(tx, ctx, claim, outcome)) && outcome === "completed")
      await stage(tx, ctx, claim, "failed");
  });
}
