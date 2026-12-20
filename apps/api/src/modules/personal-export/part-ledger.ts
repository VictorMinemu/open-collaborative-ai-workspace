import { Id } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import type { ObjectStorage } from "../artifact";
import { ExportPart, partDigest, storePart, verifyPart } from "./part-store";

export const ExportLease = z.strictObject({
  organizationId: Id,
  exportId: Id,
  generationId: Id,
  attemptId: Id,
  leaseId: Id,
});
export type ExportLease = z.infer<typeof ExportLease>;

export async function intendPart(
  core: Core,
  target: ExportLease,
  partNo: number,
  bytes: number,
  digest: string,
) {
  const { organizationId, exportId, generationId, attemptId, leaseId } = ExportLease.parse(target);
  return core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const [row] = (
      await tx.execute(
        sql`select app.intend_export_part(${exportId},${generationId},${attemptId},${leaseId},${partNo},${bytes},${digest}) as id`,
      )
    ).rows;
    if (!row?.id) throw new Error("Export write not reserved");
    return ExportPart.parse({
      organizationId,
      exportId,
      generationId,
      attemptId,
      partId: row.id,
      partNo,
      bytes,
      digest,
    });
  });
}
export async function completePart(core: Core, target: ExportLease, intent: ExportPart) {
  const { organizationId, exportId, generationId, attemptId, leaseId } = ExportLease.parse(target);
  const part = ExportPart.parse(intent);
  if (
    part.organizationId !== organizationId ||
    part.exportId !== exportId ||
    part.generationId !== generationId ||
    part.attemptId !== attemptId
  )
    throw new Error("Export write not current");
  await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const [result] = (
      await tx.execute(
        sql`select app.complete_export_part(${exportId},${generationId},${attemptId},${leaseId},${part.partId},${part.partNo},${part.bytes},${part.digest}) as current`,
      )
    ).rows;
    if (result?.current !== true) throw new Error("Export write not current");
  });
}
/** Never hand out a key or reuse a sequence. Both transactions have committed
 * before the next operation. An interrupted PUT remains in the intent ledger. */
export async function writePart(
  core: Core,
  storage: ObjectStorage,
  target: ExportLease,
  sequence: number,
  bytes: Uint8Array,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const deadline = performance.now() + 60_000;
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
  const part = await intendPart(core, target, sequence, bytes.length, partDigest(bytes));
  if (performance.now() >= deadline) throw new Error("Staging deadline passed");
  await storePart(storage, part, bytes, bounded);
  await verifyPart(storage, part, bounded);
  await completePart(core, target, part);
  return part;
}
