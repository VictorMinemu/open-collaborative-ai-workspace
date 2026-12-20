import { Id, PERSONAL_EXPORT_LIMITS as limits } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import { reviewEvent } from "../../lib/delegation-boundary";
import { HttpError } from "../../lib/errors";
import type { JobData } from "../../lib/jobs";
import { changed, type ExportContext, requireLiveOwner } from "./context";
import { ExportLease } from "./part-ledger";

export type ExportTicket = JobData<"personal_export.build">;
export async function claimExport(core: Core, input: ExportTicket) {
  const { organizationId, exportId, generationId } = input;
  return core.db.withTenant({ organizationId }, async (tx) => {
    const [claim] = (await tx.execute(sql`select * from app.delg_claim_export(${exportId},${generationId})`))
      .rows;
    if (!claim) return null;
    // Do not carry even a verified owner id between batches. Re-derive it from
    // the lease before each entry into an owner-scoped database transaction.
    return ExportLease.parse({
      organizationId,
      exportId,
      generationId,
      attemptId: claim.attempt_id,
      leaseId: claim.lease_id,
    });
  });
}
async function leaseOwner(core: Core, lease: ExportLease, renew: boolean) {
  const { organizationId, exportId, generationId, attemptId, leaseId } = ExportLease.parse(lease);
  const id = await core.db.withTenant(
    { organizationId },
    async (tx) =>
      (
        await tx.execute(sql`
   select app.delg_export_owner(${exportId},${generationId},${attemptId},${leaseId},${renew}) as owner`)
      ).rows[0]?.owner,
  );
  if (!Id.safeParse(id).success) throw changed();
  return Id.parse(id);
}
export async function readAsOwner<T>(ctx: ExportContext, target: ExportLease, fn: (tx: Tx) => Promise<T>) {
  const { organizationId, exportId, generationId, attemptId, leaseId } = ExportLease.parse(target);
  const userId = await leaseOwner(ctx.core, target, false);
  return ctx.core.db.withTenant({ organizationId, userId }, async (tx) => {
    const [current] = (
      await tx.execute(
        sql`select app.export_lease_current(${exportId},${generationId},${attemptId},${leaseId}) as current`,
      )
    ).rows;
    if (current?.current !== true) throw changed();
    await requireLiveOwner(ctx, tx, true);
    return fn(tx);
  });
}
export function heartbeat(core: Core, target: ExportLease) {
  const stop = new AbortController();
  let pending: Promise<void> | undefined;
  const interval = setInterval(() => {
    if (!pending && !stop.signal.aborted) {
      pending = leaseOwner(core, target, true)
        .then(
          () => {},
          () => stop.abort(),
        )
        .finally(() => {
          pending = undefined;
        });
    }
  }, limits.heartbeatSeconds * 1000);
  interval.unref();
  return {
    signal: stop.signal,
    async close() {
      clearInterval(interval);
      stop.abort();
      await pending;
    },
  };
}

export async function rejectBuild(core: Core, target: ExportLease, error: unknown) {
  const { organizationId, exportId, generationId, attemptId, leaseId } = ExportLease.parse(target);
  const refused = error instanceof HttpError && (error.statusCode === 403 || error.code === "export_changed");
  const excessive = error instanceof RangeError || (error instanceof HttpError && error.statusCode === 413);
  // A transient request failure is safe to retry only after all of this
  // attempt's immutable intents have been retired by the same transaction.
  const transient =
    error instanceof Error && ["SlowDown", "ServiceUnavailable", "RequestTimeout"].includes(error.name);
  const reason = refused ? "changed" : excessive ? "too_large" : transient ? "retryable" : "unavailable";
  await core.db.withTenant({ organizationId }, async (tx) => {
    const [result] = (
      await tx.execute(
        sql`select app.fail_export(${exportId},${generationId},${attemptId},${leaseId},${reason}) as result`,
      )
    ).rows;
    if (!result?.result) return;
    if (result.result === "queued")
      await core.jobs.sendInTx(tx, "personal_export.build", { organizationId, exportId, generationId });
    const event = reviewEvent("personal_export.build", { resourceId: exportId });
    await core.audit.record(tx, {
      ...event,
      actorKind: "system",
      result: refused ? "denied" : "error",
      metadata: { ...event.metadata, reason },
    });
  });
}
