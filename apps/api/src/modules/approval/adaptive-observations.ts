import { Id } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import { reviewEvent } from "../../lib/delegation-boundary";
import type { ApprovalRow } from "./registry";

/** Called before hashing the pending request. The DB verifies the two newly
 * inserted rows, owner turn, descriptor and session. A decision never comes
 * from the connector host. It is derived from the signed approval transition. */
export async function predictAdaptive(tx: Tx, row: ApprovalRow, ruleId: string, occurrence: string) {
  const value = await tx.execute(sql`select app.predict_adaptive(${ruleId},${row.id},${occurrence}) as id`);
  return Id.parse(value.rows[0]?.id);
}

export async function adaptiveObservation(
  core: Core,
  tx: Tx,
  executionId: string,
  approvalId: string,
  unknown: boolean,
) {
  const value = await tx.execute(
    sql`select app.record_adaptive_call(${executionId},${approvalId},${unknown}) as id`,
  );
  const id = Id.parse(value.rows[0]?.id);
  await core.audit.record(
    tx,
    reviewEvent("adaptive.outcome", { resourceId: id, targetId: executionId, correlationId: approvalId }),
  );
}
