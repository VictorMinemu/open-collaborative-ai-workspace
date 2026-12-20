import { Id, ReviewRevision } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import { forbidden } from "../../lib/errors";
import type { OrganizationDeps } from "./index";
import { lockDelegationPolicy } from "./rules";

/** Use only inside the caller's transaction, after any turn and stream locks.
 * Changes to the audience and authority wait on the same parent. Re-read live
 * permissions in a separate statement after this returns. The revision can
 * invalidate a preview, but cannot grant anything. */
export async function lockDelegationEpoch(tx: Tx, people: readonly string[] = []): Promise<number> {
  await lockDelegationPolicy(tx);
  const row = await tx.execute(sql`select app.share_epoch(true) as revision`);
  const epoch = ReviewRevision.safeParse(row.rows[0]?.revision);
  if (!epoch.success) throw forbidden();
  const users = Array.from(new Set(people.map((id) => Id.parse(id)))).sort();
  if (users.length) {
    const list = sql.join(
      users.map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    await tx.execute(
      sql`select user_id from app.org_members where user_id in (${list}) order by user_id for update`,
    );
  }
  return epoch.data;
}

/** Triggers have already closed the exact grants and registered cleanup intents.
 * Only the approval owner can close its cards. It checks the kind under its own lock. */
export async function invalidateDelegationEpochs(tx: Tx, approvals: OrganizationDeps["approvals"]) {
  const fenced = await tx.execute(sql`select approval_id from app.delegation_revoked_approvals()`);
  const ids = fenced.rows.map(({ approval_id }) => Id.parse(approval_id));
  if (ids.length) await approvals.closeGone(tx, { ids });
}
