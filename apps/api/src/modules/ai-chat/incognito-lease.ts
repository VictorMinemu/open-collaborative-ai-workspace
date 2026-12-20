import { PrivateLease, type PrivateTurn } from "@ocw/contracts";
import { privateSessions as leases, type Tx, tenantOf } from "@ocw/db";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { authOf, type Core, tenant } from "../../core";
import { badRequest, conflict, forbidden, HttpError, notFound } from "../../lib/errors";
import { loadAiChatPolicy, type PrivateInference, resolvePrivateInference } from "../model-gateway";
import { createPermissionService, orgResource } from "../organization";
import { buildVolatileMessages } from "./build-model-messages";
import { consumeGeneration } from "./limits";
import { capOr429 } from "./service";
import { cancelAttempt, doubtAttempt, prepareAttempt } from "./usage-attempts";

type Lease = typeof leases.$inferSelect;
type Reader = { organizationId: string; userId: string; sessionId: string };
export const PRIVATE_ABORT = "ocw:incognito:abort";
const ended = () => conflict("The private session is no longer available");
const opened = (l: Lease, now: Date) => !l.endedAt && Date.parse(l.expiresAt) > now.getTime();
const scope = (a: Reader, id: string) =>
  and(
    eq(leases.id, id),
    eq(leases.organizationId, a.organizationId),
    eq(leases.ownerUserId, a.userId),
    eq(leases.loginId, a.sessionId),
  );
async function clock(tx: Tx) {
  const result = await tx.execute<{ now: Date | string }>(sql`select clock_timestamp() as now`);
  return new Date(result.rows[0]!.now);
}
function leaseView(l: Lease, now: Date) {
  return PrivateLease.parse({
    leaseId: l.id,
    serverNow: now.toISOString(),
    openedAt: new Date(l.openedAt).toISOString(),
    expiresAt: new Date(l.expiresAt).toISOString(),
    state: opened(l, now) ? "open" : "ended",
    generationId: opened(l, now) ? l.activeAttemptId : null,
  });
}
async function lock(tx: Tx, a: Reader, id: string) {
  const [l] = await tx.select().from(leases).where(scope(a, id)).for("update");
  if (!l) throw notFound();
  return l;
}
async function checkLogin(core: Core, a: Reader) {
  return (
    (await core.identity.isSessionActive(a.sessionId, a)) &&
    (await core.identity.isMemberActive(a.organizationId, a.userId))
  );
}
function signal(tx: Tx, core: Core, l: Lease) {
  const generationId = l.activeAttemptId;
  if (generationId)
    tenantOf(tx).afterCommit(() =>
      core.bus.publish(PRIVATE_ABORT, JSON.stringify({ organizationId: l.organizationId, generationId })),
    );
}
async function audit(tx: Tx, core: Core, l: Lease, event: "opened" | "ended" | "stopped" | "admitted") {
  await core.audit.record(tx, {
    action: `incognito.${event}`,
    resourceType: "private_session",
    resourceId: l.id,
    sessionId: l.loginId,
    metadata: { ordinal: l.lastOrdinal },
  });
}
async function endLease(tx: Tx, core: Core, l: Lease) {
  if (l.endedAt) return l;
  const [updated] = await tx
    .update(leases)
    .set({ endedAt: sql`clock_timestamp()`, activeAttemptId: null })
    .where(and(eq(leases.id, l.id), isNull(leases.endedAt)))
    .returning();
  if (!updated) throw ended();
  signal(tx, core, l);
  await audit(tx, core, l, "ended");
  return updated;
}
const modelKey = (v: PrivateInference) =>
  JSON.stringify([v.resolved.ref.backend, v.resolved.ref.provider, v.resolved.ref.modelId]);

/** Per-chunk checks bypass request facts memoization. No private dialogue is ever passed here. */
async function fresh(core: Core, tx: Tx, a: Reader, l: Lease, req?: FastifyRequest) {
  const perms = createPermissionService(core);
  const allowed = req
    ? await perms.can(req, tx, "ai_chat.use", orgResource())
    : (await perms.decide(tx, { kind: "user", userId: a.userId }, "ai_chat.use", orgResource())).allowed;
  if (!allowed || l.endedAt || !(await checkLogin(core, a))) return null;
  const now = await clock(tx);
  if (!opened(l, now)) return null;
  const inference = await resolvePrivateInference(core, tx, a.userId, now, l.reviewId);
  return inference && modelKey(inference) === l.modelRef ? inference : null;
}

export async function privateChoice(core: Core, req: FastifyRequest, reviewId?: string) {
  const a = authOf(req);
  return core.db.withTenant(tenant(req), async (tx) => {
    await createPermissionService(core).assertCan(req, tx, "ai_chat.use", orgResource());
    if (!(await checkLogin(core, a))) throw forbidden();
    const choice = await resolvePrivateInference(core, tx, a.userId, await clock(tx), reviewId);
    if (!reviewId) return choice?.offer ?? { available: false as const };
    if (!choice) throw ended();
    const [l] = await tx
      .insert(leases)
      .values({
        organizationId: a.organizationId,
        ownerUserId: a.userId,
        loginId: a.sessionId,
        modelRef: modelKey(choice),
        reviewId,
      })
      .returning();
    if (!l) throw ended();
    await audit(tx, core, l, "opened");
    return leaseView(l, await clock(tx));
  });
}

export function privateControl(
  core: Core,
  req: FastifyRequest,
  id: string,
  op: "status" | "end" | "stop",
  target?: string,
) {
  const a = authOf(req);
  return core.db.withTenant(tenant(req), async (tx) => {
    const l = await lock(tx, a, id);
    const ok = await fresh(core, tx, a, l, req);
    const now = await clock(tx);
    if (op === "end" || !ok || !opened(l, now)) return leaseView(await endLease(tx, core, l), now);
    if (op !== "stop" || !target || target !== l.activeAttemptId) return leaseView(l, now);
    const [updated] = await tx
      .update(leases)
      .set({ activeAttemptId: null })
      .where(and(scope(a, id), eq(leases.activeAttemptId, target)))
      .returning();
    if (!updated) throw ended();
    signal(tx, core, l);
    await audit(tx, core, l, "stopped");
    return leaseView(updated, now);
  });
}

/** The row lock serializes the one-use request, quota charge and provider reservation.
 * Replays, including a changed dialogue with the same key, never return text or run again. */
export async function claimPrivateTurn(core: Core, req: FastifyRequest, turn: PrivateTurn) {
  const { userId, organizationId, sessionId } = authOf(req);
  const a = { userId, organizationId, sessionId };
  const result = await core.db.withTenant(tenant(req), async (tx) => {
    const l = await lock(tx, a, turn.leaseId);
    const inference = await fresh(core, tx, a, l, req);
    if (!inference) {
      await endLease(tx, core, l);
      return null;
    }
    if (l.activeAttemptId) throw conflict("A private answer is already in progress");
    const policy = await loadAiChatPolicy(tx);
    let prompt: ReturnType<typeof buildVolatileMessages>;
    try {
      prompt = buildVolatileMessages(turn.dialogue, policy.maxContextTokens);
    } catch {
      throw badRequest("Private context limit");
    }
    await capOr429(tx, userId, policy.concurrentGenerationsPerUser);
    const now = await clock(tx);
    if (!opened(l, now) || inference.reviewDeadline <= now.getTime()) {
      await endLease(tx, core, l);
      return null;
    }
    const first = await prepareAttempt(tx, {
      producer: "private",
      executionKey: l.id,
      grantId: l.id,
      ordinal: l.lastOrdinal + 1,
      requestKey: turn.requestId,
      model: inference.resolved.ref,
      at: now,
    });
    if (!first.created) throw conflict("This private request has been received");
    const admitted = await consumeGeneration(tx, {
      userId,
      backendClass: "org_key",
      policy,
      now,
      private: true,
      notices: core.notices,
    });
    if (!admitted.ok) throw new HttpError(429, "private_limit", "Generation limit reached");
    const [updated] = await tx
      .update(leases)
      .set({ activeAttemptId: first.id, lastOrdinal: first.ordinal })
      .where(
        and(
          scope(a, l.id),
          isNull(leases.endedAt),
          isNull(leases.activeAttemptId),
          gt(leases.expiresAt, sql`clock_timestamp()`),
        ),
      )
      .returning();
    if (!updated) throw ended();
    await audit(tx, core, updated, "admitted");
    return {
      actor: a,
      leaseId: l.id,
      first,
      inference,
      prompt,
      deadline: Math.min(Date.parse(l.expiresAt), inference.reviewDeadline),
      admittedAt: now.getTime(),
    };
  });
  if (!result) throw ended();
  return result;
}
export type PrivateClaim = Awaited<ReturnType<typeof claimPrivateTurn>>;
export async function running(core: Core, tx: Tx, c: PrivateClaim) {
  const l = await lock(tx, c.actor, c.leaseId);
  if (l.endedAt) return "ended";
  if (l.activeAttemptId !== c.first.id) return "stopped";
  const live = await fresh(core, tx, c.actor, l);
  const now = await clock(tx);
  if (!live || !opened(l, now) || now.getTime() >= c.deadline) return "ended";
  return "active";
}

/** An old close or delayed Stop must never clear the successor's generation. */
export function finishPrivate(core: Core, c: PrivateClaim, close: boolean) {
  return core.db.withTenant(c.actor, async (tx) => {
    const l = await lock(tx, c.actor, c.leaseId);
    if (!(await cancelAttempt(tx, c.first))) await doubtAttempt(tx, c.first);
    if (l.activeAttemptId === c.first.id) {
      if (close || !opened(l, await clock(tx))) await endLease(tx, core, l);
      else
        await tx
          .update(leases)
          .set({ activeAttemptId: null })
          .where(and(scope(c.actor, l.id), eq(leases.activeAttemptId, c.first.id)));
    }
  });
}
