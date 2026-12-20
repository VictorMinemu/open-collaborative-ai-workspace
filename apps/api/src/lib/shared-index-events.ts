import { Id, ReviewRevision } from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../core";
import type { JobData } from "./jobs";

export function sharedIndexKey(job: JobData<"file_share.index">) {
  return `shared:${job.itemId}:${job.generation}:${job.version}`;
}

export function enqueueSharedVersion(core: Core, tx: Tx, job: JobData<"file_share.index">) {
  return core.jobs.sendInTx(tx, "file_share.index", job, {
    singletonKey: sharedIndexKey(job),
    singletonSeconds: 60,
  });
}
export async function queueSharedIndex(core: Core, tx: Tx, change: { grantId: string } | { editId: string }) {
  const { organizationId } = tenantOf(tx);
  const grant = "grantId" in change ? change.grantId : null;
  const edit = "editId" in change ? change.editId : null;
  const { rows } = await tx.execute(sql`select * from app.changed_share_items(${grant},${edit})`);
  for (const row of rows)
    await enqueueSharedVersion(core, tx, {
      organizationId,
      itemId: Id.parse(row.item_id),
      generation: ReviewRevision.parse(row.generation),
      version: ReviewRevision.parse(row.version),
    });
}
