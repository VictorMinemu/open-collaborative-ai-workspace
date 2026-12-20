import type { KeyUses } from "@ocw/contracts";
import { EventTypes } from "@ocw/contracts";
import {
  agents,
  keyUseEvents as events,
  keyUseGrants as grants,
  type keyUseRequests,
  type Tx,
  vaultItems,
} from "@ocw/db";
import { count, desc, eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { notFound } from "../../lib/errors";

type Request = typeof keyUseRequests.$inferSelect;
export async function appendKeyEvent(
  tx: Tx,
  core: Core,
  row: Request,
  result: typeof events.$inferInsert.result,
  grantId: string | null = null,
  claimId: string | null = null,
) {
  const { organizationId, userId, vaultItemId, revision, agentId, id: requestId } = row;
  await tx
    .insert(events)
    .values({ organizationId, userId, vaultItemId, revision, agentId, requestId, result, grantId, claimId });
  await core.realtime.appendEvent(tx, `user:${userId}`, EventTypes.keyUseUpdated, { id: requestId });
  const byAgent =
    row.operation !== "mail" && ["pending", "claimed", "consumed", "failed", "unknown"].includes(result);
  await core.audit.record(tx, {
    userId,
    agentId,
    ...(byAgent ? { actorKind: "agent" as const, actorId: agentId } : {}),
    result:
      result === "declined" ? "denied" : result === "failed" || result === "unknown" ? "error" : "success",
    action: `key_use.${result}`,
    resourceType: "key_use_request",
    resourceId: requestId,
    metadata: { agentId, vaultItemId, revision, grantId, claimId },
  });
}

/** Keep the actual PostgreSQL microseconds. A JS date rounded to milliseconds would skip events. */
export async function keyHistory(
  tx: Tx,
  cursor?: string,
  limit = 30,
): Promise<Pick<KeyUses, "history" | "nextCursor" | "total">> {
  const [anchor] = cursor ? await tx.select({ id: events.id }).from(events).where(eq(events.id, cursor)) : [];
  if (cursor && !anchor) throw notFound();
  const [n] = await tx.select({ n: count() }).from(events);
  const rows = await tx
    .select({ e: events, keyName: vaultItems.name, agentName: agents.name, scope: grants.scope })
    .from(events)
    .leftJoin(vaultItems, eq(vaultItems.id, events.vaultItemId))
    .leftJoin(agents, eq(agents.id, events.agentId))
    .leftJoin(grants, eq(grants.id, events.grantId))
    .where(
      anchor
        ? sql`(${events.createdAt},${events.id}) < (select created_at,id from app.key_use_events where id=${anchor.id})`
        : undefined,
    )
    .orderBy(desc(events.createdAt), desc(events.id))
    .limit(limit + 1);
  const history = rows.slice(0, limit).map(({ e, keyName, agentName, scope }) => ({
    id: e.id,
    at: new Date(e.createdAt).toISOString(),
    result: e.result,
    scope,
    item: keyName ? { id: e.vaultItemId, revision: e.revision, name: keyName } : null,
    agent: keyName && agentName ? { id: e.agentId, name: agentName } : null,
  }));
  return { history, nextCursor: rows.length > limit ? (history.at(-1)?.id ?? null) : null, total: n?.n ?? 0 };
}
