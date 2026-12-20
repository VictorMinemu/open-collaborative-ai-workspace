import { backgroundRequests as B, type Tx, tenantOf } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import { canonicalHash } from "./canonical-json";
import { conflict, notFound } from "./errors";

/** A request ID belongs to one owner, one action and exactly one canonical body.
 * Serialize even when there is no resource row to lock yet. A retry must still
 * pass today's access checks before the caller projects the current resource. */
export async function backgroundRequest(tx: Tx, requestId: string, action: string, body: unknown) {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) throw notFound();
  const actionHash = canonicalHash([action, body]);
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`background:${organizationId}:${userId}:${requestId}`},0))`,
  );
  const [saved] = await tx.select().from(B).where(eq(B.requestId, requestId));
  if (saved && saved.actionHash !== actionHash)
    throw conflict("This request was already used for a different change.");
  return {
    previous: saved?.resourceId ?? null,
    async save(resourceId: string) {
      await tx.insert(B).values({ organizationId, userId, requestId, actionHash, resourceId });
    },
  };
}
