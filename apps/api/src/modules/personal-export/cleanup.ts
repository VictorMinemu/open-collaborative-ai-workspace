import { Id } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { reviewEvent } from "../../lib/delegation-boundary";
import type { ObjectStorage } from "../artifact";
import { type PartAddress, partKey, removePart } from "./part-store";

const due = z.strictObject({ organization_id: Id, export_id: Id });
const retired = z.strictObject({
  part_id: Id,
  attempt_id: Id,
  generation_id: Id,
  part_no: z.int().min(1).max(128),
  verify_after: z.coerce.date(),
});
const recovered = z.strictObject({
  generation_id: Id,
  action: z.enum(["changed", "failed", "expired", "queued"]),
});
async function recover(core: Core, organizationId: string, exportId: string) {
  return core.db.withTenant({ organizationId }, async (tx) => {
    const [result] = (await tx.execute(sql`select * from app.recover_export(${exportId})`)).rows;
    if (!result) return 0;
    const { generation_id: generationId, action } = recovered.parse(result);
    if (action === "queued") {
      await core.jobs.sendInTx(
        tx,
        "personal_export.build",
        { organizationId, exportId, generationId },
        { singletonKey: generationId, singletonSeconds: 60 },
      );
    } else {
      const event = reviewEvent("personal_export.cancel", { resourceId: exportId });
      await core.audit.record(tx, {
        ...event,
        actorKind: "system",
        metadata: { ...event.metadata, reason: action },
      });
    }
    return 1;
  });
}
async function remove(core: Core, storage: ObjectStorage | null, address: PartAddress) {
  const { organizationId, exportId, generationId, attemptId, partId } = address;
  let state: "removed" | "missing" | "failed" = "failed";
  try {
    if (storage) {
      const exists = await storage.head(partKey(address));
      await removePart(storage, address);
      state = exists ? "removed" : "missing";
    }
  } catch {
    // The immutable tombstone outlives the operation, even upon partial success.
    state = "failed";
  }
  if (state === "failed")
    core.log.warn({ organizationId, resourceId: exportId }, "Personal export removal will retry");
  return core.db.withTenant({ organizationId }, async (tx) => {
    const [update] = (
      await tx.execute(
        sql`select app.record_export_absence(${exportId},${generationId},${attemptId},${partId},${state}) as result`,
      )
    ).rows;
    if (!update?.result) return 0;
    const event = reviewEvent("personal_export.delete", { resourceId: exportId, targetId: partId });
    await core.audit.record(tx, {
      ...event,
      actorKind: "system",
      result: state === "failed" ? "error" : "success",
      metadata: { ...event.metadata, stage: update.result },
    });
    return 1;
  });
}
/** The sweep may know an export id, never an arbitrary prefix or full key.
 * The exact retired intents also include unacknowledged writes. */
export async function purgeExport(
  core: Core,
  storage: ObjectStorage | null,
  organizationId: string,
  exportId: string,
) {
  const rows = await core.db.withTenant({ organizationId }, async (tx) =>
    z
      .array(retired)
      .max(100)
      .parse((await tx.execute(sql`select * from app.delg_export_cleanup(${exportId})`)).rows),
  );
  let count = 0;
  for (const row of rows)
    count += await remove(core, storage, {
      organizationId,
      exportId,
      generationId: row.generation_id,
      attemptId: row.attempt_id,
      partId: row.part_id,
      partNo: row.part_no,
    });
  return count;
}
export async function runExportSweep(core: Core, storage: ObjectStorage | null) {
  const tickets = z
    .array(due)
    .max(100)
    .parse((await core.db.pool.query("select * from app.delg_due_exports()")).rows);
  let count = 0;
  for (const { organization_id: organizationId, export_id: exportId } of tickets) {
    try {
      count += await recover(core, organizationId, exportId);
      count += await purgeExport(core, storage, organizationId, exportId);
    } catch {
      core.log.warn({ organizationId, resourceId: exportId }, "Private export needs another cleanup pass");
    }
  }
  return count;
}
