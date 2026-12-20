import { Id } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { reviewEvent } from "../../lib/delegation-boundary";

const due = z.strictObject({ organization_id: Id, kind: z.enum(["claim", "activation"]), id: Id });

/** No effect is retried. Discovery is unscoped and IDs only. Settlement is
 * scoped to the tenant and rechecks both the terminal marker and DB clock. */
export async function runAdaptiveSweep(core: Pick<Core, "db" | "audit" | "log">) {
  const result = await core.db.pool.query("select * from app.due_adaptive()");
  const rows = z.array(due).max(100).parse(result.rows);
  let count = 0;
  for (const ticket of rows) {
    try {
      const closed = await core.db.withTenant({ organizationId: ticket.organization_id }, async (tx) => {
        const result = await tx.execute(
          sql`select app.expire_adaptive(${ticket.kind},${ticket.id}) as closed`,
        );
        if (result.rows[0]?.closed !== true) return false;
        await core.audit.record(tx, {
          ...reviewEvent("adaptive.hold", { resourceId: ticket.id }),
          actorKind: "system",
          result: "denied",
        });
        return true;
      });
      if (closed) count++;
    } catch {
      core.log.warn(
        { organizationId: ticket.organization_id, resourceId: ticket.id },
        "Unable to close an expired lookup",
      );
    }
  }
  // The same minute tick reaps expired, session-private dedupe coordinates.
  // Trust markers survive independently of the one-day receipt retention period.
  await core.db.pool.query("select app.retire_transfer_reviews()");
  return count;
}
