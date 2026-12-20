import { randomUUID } from "node:crypto";
import {
  type AgentChannelDelegate,
  DELEGATE_KIND,
  DELEGATION_LIMITS,
  type DelegateResult,
  DelegationReview,
  type DelegationSelection,
} from "@ocw/contracts";
import {
  delegatedActions as actions,
  type agentTurns,
  approvalRequests,
  type Tx,
  delegatedTargets as targets,
  tenantOf,
} from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { reviewEvent } from "../../lib/delegation-boundary";
import { conflict } from "../../lib/errors";
import type { ApprovalService } from "../approval";
import { convTopic } from "../chat";
import { freezeDelegationReview } from "../tool-approval";
import { delegatedConfiguration } from "./configure";
import {
  authorityCommitment,
  changed,
  digest,
  liveDelegation,
  liveDelegationSource,
  withDelegation,
} from "./delegation-live";
import { delegatedCreation } from "./delegation-template";
import { activeMandate } from "./mandates";

/** Serialize the rate limit and the reservation with the source and the human
 * approval. No submitted id or parameter can cause a bot mutation here. */
export async function proposeDelegation(
  core: Core,
  tx: Tx,
  approvals: Pick<ApprovalService, "request">,
  input: AgentChannelDelegate,
  initial: typeof agentTurns.$inferSelect,
  claim: (turn: typeof agentTurns.$inferSelect) => Promise<boolean>,
): Promise<DelegateResult> {
  const { agentId, eventId, proposal: p } = input;
  const { organizationId, userId: requesterId } = tenantOf(tx);
  if (
    !requesterId ||
    initial.userId !== requesterId ||
    initial.eventId !== eventId ||
    initial.agentId !== agentId
  )
    throw changed();
  await core.realtime.lockStreams(tx, [convTopic(initial.conversationId)]);
  const { source, turn } = await liveDelegationSource(core, tx, { requesterId, agentId, eventId }, true);
  const scope: DelegationSelection =
    p.operation === "create"
      ? { operation: "create", unitId: p.unitId }
      : { operation: "configure", targetId: p.targetId };
  const { mandate, policyRevision, now } = await activeMandate(tx, requesterId, agentId, scope);
  const fields = p.operation === "create" ? p : p.changes;
  if (
    (fields.name !== undefined && !mandate.fields.includes("name")) ||
    (fields.description !== undefined && !mandate.fields.includes("description"))
  )
    throw changed();
  const inputDigest = digest(p);
  const [prior] = await tx.select().from(actions).where(eq(actions.eventId, eventId));
  if (prior) {
    if (prior.mandateId !== mandate.id || prior.settledAt) throw changed();
    const [row] = await tx
      .select()
      .from(approvalRequests)
      .where(eq(approvalRequests.id, prior.approvalId))
      .for("update");
    if (row?.status !== "pending") throw changed();
    await withDelegation(tx, row, (action, review) => liveDelegation(core, tx, row, action, review));
    if (prior.inputDigest !== inputDigest)
      throw conflict("This turn already proposed a change.", "delegation_conflict");
    return { status: "proposed", approvalId: row.id };
  }
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`delegation:${organizationId}:${requesterId}:${agentId}`},0))`,
  );
  const [counts] = await tx
    .select({
      recent: sql<number>`count(*) filter (where ${actions.createdAt}>clock_timestamp()-interval '1 hour')::int`,
      pending: sql<number>`count(*) filter (where ${actions.settledAt} is null and ${actions.expiresAt}>clock_timestamp())::int`,
    })
    .from(actions)
    .where(and(eq(actions.agentId, agentId), eq(actions.requesterId, requesterId)));
  if (
    !counts ||
    counts.recent >= DELEGATION_LIMITS.proposalsPerHour ||
    counts.pending >= DELEGATION_LIMITS.pending
  )
    return { status: "refused", reason: "limit" };
  const edit = p.operation === "configure" ? await delegatedConfiguration(tx, agentId, requesterId, p) : null;
  const change = edit?.change ?? (await delegatedCreation(core, tx, mandate.requester, p));
  const targetId = p.operation === "configure" ? p.targetId : randomUUID();
  const ttlMs = Math.min(
    DELEGATION_LIMITS.approvalMinutes * 60000,
    new Date(mandate.expiresAt).getTime() - now,
  );
  if (ttlMs < 1 || (edit && edit.row.unitId !== mandate.unitId)) throw changed();
  if (!(await claim(turn))) return { status: "refused", reason: "limit" };
  const resourceId = randomUUID();
  const result = await approvals.request(tx, {
    kind: DELEGATE_KIND,
    resourceId,
    requestedByAgentId: agentId,
    requestedForUserId: requesterId,
    eventId,
    ttlMs,
    card: {
      agentId,
      conversationId: source.conversationId,
      inReplyToMessageId: source.messageId,
      threadRootMessageId: null,
    },
    beforeHash: async (inner, row) => {
      const expiresAt = new Date(row.expiresAt).toISOString();
      if (new Date(expiresAt) > new Date(mandate.expiresAt)) throw changed();
      const review = DelegationReview.parse({
        actor: mandate.actor,
        requester: mandate.requester,
        scopeName: mandate.scopeName,
        unitId: mandate.unitId,
        targetId,
        change,
        expiresAt,
      });
      if (change.operation === "create") {
        await inner
          .update(targets)
          .set({ releasedAt: sql`clock_timestamp()` })
          .where(
            and(
              eq(targets.username, change.username),
              isNull(targets.releasedAt),
              sql`${targets.expiresAt}<=clock_timestamp()`,
            ),
          );
        const [saved] = await inner
          .insert(targets)
          .values({
            id: targetId,
            organizationId,
            mandateId: mandate.id,
            username: change.username,
            expiresAt: row.expiresAt,
          })
          .onConflictDoNothing()
          .returning({ id: targets.id });
        if (!saved) throw changed();
      }
      const signature = await freezeDelegationReview(inner, row, {
        requesterId,
        agentId,
        unitId: mandate.unitId,
      });
      await inner.insert(actions).values({
        organizationId,
        id: resourceId,
        requesterId,
        agentId,
        eventId,
        sessionId: source.sessionId,
        conversationId: source.conversationId,
        mandateId: mandate.id,
        mandateRevision: mandate.revision,
        policyRevision,
        approvalId: row.id,
        targetId: edit ? targetId : null,
        reservedId: edit ? null : targetId,
        review: { ...review },
        expiresAt: row.expiresAt,
        targetRevision: edit?.revision ?? "1",
        inputDigest,
        beforeDigest: digest(edit?.change.before ?? null),
        authorityDigest: authorityCommitment(mandate, signature),
      });
    },
  });
  await core.audit.record(tx, {
    ...reviewEvent("delegation.propose", {
      resourceId,
      requesterId,
      agentId,
      targetId,
      eventId,
      revision: mandate.revision,
      correlationId: result.id,
    }),
    actorKind: "agent",
    actorId: agentId,
  });
  return { status: "proposed", approvalId: result.id };
}
