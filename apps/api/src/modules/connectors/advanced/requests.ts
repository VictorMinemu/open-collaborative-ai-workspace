import { ADVANCED_LIMITS, ComposioToolkitSlug } from "@ocw/contracts";
import {
  advancedConnectionRequests as requests,
  type Tx,
  tenantOf,
  advancedConnectionWaiters as waiters,
} from "@ocw/db";
import { and, count, eq, gt, sql } from "drizzle-orm";
import type { Core } from "../../../core";
import { conflict } from "../../../lib/errors";
import { lockProvider } from "../providers/composio";
import { providerState } from "../providers/registry";

type Actor = { organizationId: string; userId: string };

/** Same lock order as key save. Recheck the provider after recording a request in case
 * a sign-in became available while its card was being posted. */
export async function ensureAdvancedRequest(
  core: Core,
  tx: Tx,
  input: Actor & { toolkit: string; connectRequestId: string | null },
) {
  const { organizationId, userId, connectRequestId } = input;
  const toolkit = ComposioToolkitSlug.parse(input.toolkit);
  if (tenantOf(tx).organizationId !== organizationId || tenantOf(tx).userId !== userId)
    throw new Error("Invalid requester");
  await lockProvider(tx, organizationId);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ocw:advanced_request:${organizationId}`}))`);
  const [fresh] = await tx.insert(requests).values({ organizationId }).onConflictDoNothing().returning();
  const request =
    fresh ?? (await tx.select().from(requests).where(eq(requests.status, "open")).for("update"))[0];
  if (!request) throw conflict("The request just closed. Please try again.");
  const requestId = request.id;
  const [previous] = await tx
    .select()
    .from(waiters)
    .where(and(eq(waiters.requestId, requestId), eq(waiters.userId, userId), eq(waiters.toolkit, toolkit)))
    .for("update");
  const cutoff = sql`now()-interval '14 days'`;
  if (
    previous?.status === "waiting" &&
    Date.parse(previous.createdAt) > Date.now() - ADVANCED_LIMITS.waiterTtlDays * 86400000
  ) {
    // The same member may have asked again in a different chat. Keep the wait and
    // its original deadline, and release only the most recent card.
    if (connectRequestId && previous.connectRequestId !== connectRequestId) {
      if (previous.connectRequestId) {
        const bridge = core.chatAgent.connectCards();
        if (!bridge) throw new Error("Missing connect cards provider");
        await bridge.wakeAdvanced(tx, { requestId: previous.connectRequestId, action: "cancel" });
      }
      await tx.update(waiters).set({ connectRequestId }).where(eq(waiters.id, previous.id));
    }
    return { requestId, waiterId: previous.id, created: false, joined: false };
  }
  const [live] = await tx
    .select({ n: count() })
    .from(waiters)
    .where(and(eq(waiters.userId, userId), eq(waiters.status, "waiting"), gt(waiters.createdAt, cutoff)));
  if ((live?.n ?? 0) >= ADVANCED_LIMITS.perMemberWaiting)
    throw conflict("You already have five pending connections.", "advanced_waiting_limit");
  const [wait] = await tx
    .insert(waiters)
    .values({ organizationId, userId, toolkit, requestId, connectRequestId })
    .onConflictDoUpdate({
      target: [waiters.requestId, waiters.userId, waiters.toolkit],
      set: { connectRequestId, status: "waiting", createdAt: sql`now()`, endedAt: null },
    })
    .returning();
  if (!wait) throw new Error("Missing waiter");
  await core.audit.record(tx, {
    action: "connector.advanced_requested",
    resourceType: "advanced_connection_request",
    resourceId: requestId,
    metadata: { waiterId: wait.id },
  });
  if ((await providerState(tx, core)) === "on") {
    // The save committed before we acquired the lock. Never leave a waiter behind on an enabled provider.
    const [provider] = (
      await tx.execute<{ set_by: string }>(
        sql`select set_by from app.connection_providers where provider='composio'`,
      )
    ).rows;
    if (provider) await closeAdvancedRequest(core, tx, { organizationId, userId: provider.set_by });
  } else await core.jobs.sendInTx(tx, "advanced_connection.notify_admins", { organizationId, requestId });
  return { requestId, waiterId: wait.id, created: !!fresh, joined: !fresh };
}

/** Called under the provider lock in the saving transaction. The update is the single claim. */
export async function closeAdvancedRequest(
  core: Core,
  tx: Tx,
  { organizationId, userId }: Actor,
  activating = false,
) {
  const [closed] = await tx
    .update(requests)
    .set({ status: "closed", closedReason: "key_saved", closedBy: userId, closedAt: sql`now()` })
    .where(and(eq(requests.organizationId, organizationId), eq(requests.status, "open")))
    .returning();
  if (!closed && !activating) return;
  // A worker can have observed the provider off after a previous activation. On
  // activation only, recover those live waits too. The worker claims each under lock.
  const { rows } = await tx.execute<{ waiter_id: string; user_id: string }>(
    sql`select w.waiter_id,w.user_id from app.advanced_connection_requests r
        cross join lateral app.advanced_request_waiters(r.organization_id,r.id) w
        where r.organization_id=${organizationId}::uuid and r.closed_reason='key_saved'
        and (r.id=${closed?.id ?? null}::uuid or (${activating}::boolean and r.closed_at > now()-interval '14 days'))`,
  );
  for (const w of rows)
    await core.jobs.sendInTx(tx, "advanced_connection.wake", {
      organizationId,
      waiterId: w.waiter_id,
      userId: w.user_id,
    });
  if (closed)
    await core.jobs.sendInTx(tx, "advanced_connection.notify_admins", {
      organizationId,
      requestId: closed.id,
    });
}
