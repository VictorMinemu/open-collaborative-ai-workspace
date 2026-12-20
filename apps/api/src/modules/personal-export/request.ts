import { randomUUID } from "node:crypto";
import {
  PERSONAL_EXPORT_LIMITS as limits,
  type PersonalExportRequest,
  PersonalExportStatus,
} from "@ocw/contracts";
import {
  personalExportItems,
  personalExportReceipts,
  personalExports,
  type TenantCtx,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { auditedChange, reviewEvent } from "../../lib/delegation-boundary";
import { conflict, HttpError, notFound } from "../../lib/errors";
import { exportDigest } from "../../lib/export-origin";
import { changed, type ExportContext, requireLiveOwner, tooLarge, unavailable } from "./context";
import { type ExportRow, freezeInventory, loadInventory, recheckInventory } from "./inventory";

const live = (row: ExportRow) => !row.retiredAt;
export function describeExport(row: ExportRow): PersonalExportStatus {
  const summary = {
    id: row.id,
    categories: row.categories,
    cutoff: new Date(row.cutoff).toISOString(),
    included: row.included,
    excluded: row.excluded,
    status: row.status,
  };
  if (row.status === "ready")
    return PersonalExportStatus.parse({
      ...summary,
      bytes: row.bytes,
      sha256: row.archiveDigest,
      expiresAt: row.expiresAt ? new Date(row.expiresAt).toISOString() : null,
    });
  if (live(row)) return PersonalExportStatus.parse({ ...summary, completed: row.completed });
  return PersonalExportStatus.parse({ ...summary, reason: row.reason });
}

/** Read status separately from admission so a later session can still
 * remove a copy, but never obtains the original session's download. */
export async function exportStatus(tx: Tx, row: ExportRow) {
  const status = describeExport(row);
  if (status.status !== "ready") return status;
  if (row.sessionId !== tenantOf(tx).sessionId)
    return PersonalExportStatus.parse({ ...status, requiresOriginalSession: true });
  const r = personalExportReceipts;
  const [last] = await tx
    .select({ result: r.result, started: r.startedAt, claimed: r.claimedAt })
    .from(r)
    .where(and(eq(r.exportId, row.id), eq(r.generationId, row.generationId), eq(r.sessionId, row.sessionId)))
    .orderBy(desc(r.createdAt))
    .limit(1);
  if (!last?.claimed) return status;
  const transfer = last.result ?? (last.started ? "started" : "claimed");
  return PersonalExportStatus.parse({ ...status, transfer });
}

export async function lockExport(tx: Tx, id?: string) {
  const { userId } = tenantOf(tx);
  if (!userId) throw notFound();
  const [row] = await tx
    .select()
    .from(personalExports)
    .where(and(eq(personalExports.ownerId, userId), id ? eq(personalExports.id, id) : undefined))
    .orderBy(desc(personalExports.createdAt))
    .limit(1)
    .for("update");
  if (id && !row) throw notFound();
  return row;
}
export async function retireExport(
  ctx: Pick<ExportContext, "core">,
  tx: Tx,
  row: ExportRow,
  reason: "expired" | "cancelled" | "changed",
) {
  if (!live(row)) return row;
  const [closed] = await tx
    .update(personalExports)
    .set({ status: reason, reason, retiredAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(personalExports.id, row.id),
        eq(personalExports.generationId, row.generationId),
        isNull(personalExports.retiredAt),
      ),
    )
    .returning();
  if (!closed) throw changed();
  const event = reviewEvent("personal_export.cancel", { resourceId: row.id, requesterId: row.ownerId });
  await ctx.core.audit.record(tx, { ...event, metadata: { ...event.metadata, reason } });
  return closed;
}
export async function currentExport(ctx: ExportContext, tx: Tx, row: ExportRow) {
  if (!live(row)) return row;
  const [state] = (
    await tx.execute(
      sql`select coalesce(expires_at,deadline_at)<=clock_timestamp() as expired from app.personal_exports where id=${row.id}`,
    )
  ).rows;
  if (!state) throw notFound();
  if (state.expired === true) return retireExport(ctx, tx, row, "expired");
  try {
    await recheckInventory(ctx, tx, await loadInventory(tx, row));
  } catch (error) {
    if (error instanceof HttpError && error.code === "export_changed")
      return retireExport(ctx, tx, row, "changed");
    throw error;
  }
  return row;
}

function requestSignature(input: PersonalExportRequest) {
  return exportDigest({
    categories: [...input.categories].sort(),
    selected: input.selected ? [...input.selected].sort((a, b) => a.id.localeCompare(b.id)) : null,
  });
}
async function admission(ctx: ExportContext, tx: Tx, request: PersonalExportRequest, lock: boolean) {
  const { organizationId, sessionId } = tenantOf(tx);
  const ownerId = await requireLiveOwner(ctx, tx);
  if (!sessionId) throw notFound();
  if (lock)
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`personal-export:${organizationId}`},0))`,
    );
  const [previous] = await tx
    .select()
    .from(personalExports)
    .where(
      and(
        eq(personalExports.ownerId, ownerId),
        eq(personalExports.sessionId, sessionId),
        eq(personalExports.requestKey, request.idempotencyKey),
      ),
    )
    .for("update");
  if (previous) {
    if (previous.requestDigest !== requestSignature(request)) throw changed();
    return describeExport(await currentExport(ctx, tx, previous));
  }
  const [active] = await tx
    .select()
    .from(personalExports)
    .where(and(eq(personalExports.ownerId, ownerId), isNull(personalExports.retiredAt)))
    .for("update");
  if (active && live(await currentExport(ctx, tx, active)))
    throw conflict("An export is already open.", "export_open");
  const [capacity] = (
    await tx.execute(sql`select app.export_capacity() as available,
  (select count(*) from app.personal_exports where owner_id=${ownerId} and created_at>clock_timestamp()-interval '1 hour')::integer as recent`)
  ).rows;
  if (!capacity?.available || Number(capacity.recent) >= limits.hourly)
    throw new HttpError(429, "export_limit", "Try again later.");
  return null;
}

export async function requestExport(
  ctx: ExportContext,
  owner: TenantCtx,
  input: PersonalExportRequest,
  signal: AbortSignal,
) {
  const { core } = ctx;
  const id = randomUUID();
  const event = reviewEvent("personal_export.request", { resourceId: id });
  const replay = await auditedChange(core, owner, event, (tx) => admission(ctx, tx, input, false));
  if (replay) return replay;
  // This transaction has a consistent cutoff. All object I/O ends before
  // taking the lock to verify and commit the immutable inventory and job.
  const snapshot = await freezeInventory(ctx, owner, input, signal).catch(async (error: unknown) => {
    const limited = error instanceof RangeError;
    const denied = error instanceof HttpError && error.statusCode < 500;
    await core.db.withTenant(owner, (tx) =>
      core.audit.record(tx, { ...event, result: limited || denied ? "denied" : "error" }),
    );
    if (limited) throw tooLarge();
    if (denied) throw error;
    throw unavailable();
  });
  return auditedChange(core, owner, event, async (tx) => {
    signal.throwIfAborted();
    const replay = await admission(ctx, tx, input, true);
    if (replay) return replay;
    const { organizationId, userId, sessionId } = tenantOf(tx);
    if (!userId || !sessionId) throw notFound();
    await recheckInventory(ctx, tx, snapshot.items);
    signal.throwIfAborted();
    const generationId = randomUUID();
    const { categories, selectionDigest, cutoff, items, excluded } = snapshot;
    const [queued] = await tx
      .insert(personalExports)
      .values({
        id,
        organizationId,
        ownerId: userId,
        sessionId,
        generationId,
        requestKey: input.idempotencyKey,
        requestDigest: requestSignature(input),
        categories,
        selectionDigest,
        cutoff: cutoff.toISOString(),
        included: items.length,
        excluded,
        deadlineAt: new Date(cutoff.getTime() + limits.buildMinutes * 60_000).toISOString(),
      })
      .returning();
    if (!queued) throw unavailable();
    for (let offset = 0; offset < items.length; offset += 250) {
      const batch = items.slice(offset, offset + 250);
      await tx.insert(personalExportItems).values(
        batch.map((proof, i) => ({
          ...proof,
          organizationId,
          exportId: id,
          generationId,
          ordinal: offset + i + 1,
        })),
      );
    }
    const job = await core.jobs.sendInTx(tx, "personal_export.build", {
      organizationId,
      exportId: id,
      generationId,
    });
    if (!job) throw unavailable();
    await core.audit.record(tx, event);
    return describeExport(queued);
  });
}
