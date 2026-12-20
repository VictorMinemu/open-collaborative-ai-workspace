import type { MiniAppTarget } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { OrganizationAccessChange } from "../organization";
import type { MiniApps } from "./context";
import { invalidateMiniAppMounts, lockIssuance } from "./invalidations";

export type AuthorityChange = OrganizationAccessChange | { appId: string; target?: MiniAppTarget };

/** Retire current capabilities in the changing transaction. Re-enabling a member never reopens an old mount. */
export async function invalidateAppAuthority(tx: Tx, ctx: MiniApps, change: AuthorityChange) {
  const [kind, id] =
    "appId" in change
      ? [change.target ? "audience" : "app", change.appId]
      : "userId" in change
        ? ["member", change.userId]
        : "unitId" in change
          ? ["team", change.unitId]
          : ["policy", null];
  if (!("appId" in change)) await lockIssuance(tx, true);
  const retired = await tx.execute<{ id: string }>(
    sql`select approval_id as id from app.retire_mini_app_authority(${kind},${id}::uuid)`,
  );
  await invalidateMiniAppMounts(tx, ctx, change);
  const ids = retired.rows.map((row) => row.id);
  if (ids.length) await ctx.approvals.closeGone(tx, { ids });
}
