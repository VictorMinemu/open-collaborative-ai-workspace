import { browserContexts as pages, type Tx, tenantOf } from "@ocw/db";
import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { JobData } from "../../lib/jobs";
import type { SandboxdClient } from "../sandbox";
import { SandboxdRefusedError } from "../sandbox";
import { stopSignIns } from "./signin-card";
import { announce } from "./takeover";

type Ended = Pick<typeof pages.$inferSelect, "id" | "agentId">;
type Close = JobData<"signin.close">;

/** Closed context IDs are immutable. Both the immediate attempt and the queue
 * lock the tombstone. A replaced page always gets a different context ID. */
export async function runPrivateClose(
  core: Core,
  client: SandboxdClient | null,
  { organizationId, agentId, contextId }: Close,
  terminal: boolean,
) {
  await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const condition = and(
      eq(pages.id, contextId),
      eq(pages.agentId, agentId),
      eq(pages.privateClosePending, true),
      isNotNull(pages.closedAt),
    );
    const [pending] = await tx.select({ id: pages.id }).from(pages).where(condition).for("update");
    if (!pending) return;
    let closed = false;
    try {
      if (client) {
        const answer = await client.call(
          "contextClose",
          { target: { orgId: organizationId, agentId }, contextId },
          { timeoutMs: 5000 },
        );
        closed = answer.closed === true;
      }
    } catch (e) {
      closed = e instanceof SandboxdRefusedError && e.code === "no_context";
    }
    if (!closed && !terminal) throw Error("Browser close unavailable");
    await tx.update(pages).set({ privateClosePending: false }).where(condition);
    await core.audit.record(tx, {
      action: closed ? "signin_private.closed" : "signin_private.close_failed",
      actorKind: "system",
      agentId,
      resourceType: "browser_context",
      resourceId: contextId,
      result: closed ? "success" : "error",
      metadata: closed ? {} : { reason: "broker_unavailable" },
    });
  });
}

/** Written in the transaction that closes the page. A crash after commit can
 * delay only broker cleanup. A retry cannot read the user, site or session. */
export async function deliverPrivateClose(
  tx: Tx,
  core: Core,
  client: SandboxdClient | null,
  { id: contextId, agentId }: Ended,
) {
  const { organizationId, afterCommit } = tenantOf(tx);
  const data = { organizationId, contextId, agentId };
  await core.jobs.sendInTx(tx, "signin.close", data, { singletonKey: contextId, singletonSeconds: 300 });
  afterCommit(async () => {
    await announce(core.bus, organizationId, contextId).catch(() => {});
    if (client) await runPrivateClose(core, client, data, false).catch(() => {});
  });
}

/** The membership trigger already fenced owner and recipient sessions, holds,
 * key requests and reviewed grants. Finish the existing sign-in cards and
 * enqueue the physical close without selecting any profile material. */
export async function revokeMemberAuthority(
  tx: Tx,
  core: Core,
  client: SandboxdClient | null,
  targetUserId: string,
) {
  const pagesToClose = await tx
    .select({ id: pages.id, agentId: pages.agentId })
    .from(pages)
    .where(
      and(
        eq(pages.privateClosePending, true),
        isNotNull(pages.closedAt),
        sql`(${pages.requestedForUserId}=${targetUserId}::uuid or (${pages.closedAt}>=transaction_timestamp() and ${pages.endReason}='access_lost'))`,
      ),
    )
    .orderBy(asc(pages.id));
  for (const page of pagesToClose) {
    await stopSignIns(tx, core, { contextId: page.id, reason: "access_lost" });
    await deliverPrivateClose(tx, core, client, page);
  }
  await core.audit.record(tx, {
    action: "member.private_access_revoked",
    resourceType: "member",
    resourceId: targetUserId,
    result: "success",
    metadata: {},
  });
}

export async function retryPrivateCloses(tx: Tx, core: Core, client: SandboxdClient | null, now: number) {
  const [retired] = (
    await tx.execute<{ n: number }>(
      sql`select app.expire_derived_sessions(${new Date(now).toISOString()}::timestamptz) as n`,
    )
  ).rows;
  const pending = await tx
    .select({ id: pages.id, agentId: pages.agentId })
    .from(pages)
    .where(and(eq(pages.privateClosePending, true), isNotNull(pages.closedAt)))
    .orderBy(asc(pages.closedAt), asc(pages.id))
    .limit(100);
  for (const page of pending) {
    await stopSignIns(tx, core, { contextId: page.id, reason: "access_lost" });
    await deliverPrivateClose(tx, core, client, page);
  }
  return retired?.n ?? 0;
}
