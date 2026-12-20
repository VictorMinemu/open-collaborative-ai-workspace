import {
  canonicalJson,
  DELEGATE_KIND,
  DELEGATE_TOOL,
  type DelegationMandate,
  DelegationReview,
  type DelegationSelection,
  isPrivateBotChat,
} from "@ocw/contracts";
import {
  agentTurns,
  approvalReviewBindings,
  delegatedActions,
  delegatedTargets,
  delegatedTurns,
  messages,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { ZodError } from "zod";
import type { Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { conflict, HttpError } from "../../lib/errors";
import type { ApprovalRow } from "../approval";
import { convTopic, createConversationAccess } from "../chat";
import { delegationReviewState, lockReviewSources } from "../tool-approval";
import { delegatedConfiguration } from "./configure";
import { reviewedCreation } from "./delegation-template";
import { activeMandate } from "./mandates";

export type DelegatedAction = typeof delegatedActions.$inferSelect;
export const changed = () => conflict("Review this change again with your bot.", "delegation_changed");
export const digest = (value: unknown) => sha256Hex(canonicalJson(value));
export const authorityCommitment = (mandate: DelegationMandate, review: string) =>
  digest(["delegate", 1, mandate.commitment, mandate.fields, review]);
export function reviewedScope(review: DelegationReview): DelegationSelection {
  return review.change.operation === "create"
    ? { operation: "create", unitId: review.unitId }
    : { operation: "configure", targetId: review.targetId };
}

/** Origin comes only from the delivered ledger and the message's server-side session.
 * A normal reply may finish while a human is reading a pending proposal. Stop always wins. */
export async function liveDelegationSource(
  core: Core,
  tx: Tx,
  requested: { requesterId: string; agentId: string; eventId: string },
  proposing: boolean,
) {
  const [source] = await tx
    .select()
    .from(delegatedTurns)
    .where(
      and(
        eq(delegatedTurns.eventId, requested.eventId),
        eq(delegatedTurns.agentId, requested.agentId),
        eq(delegatedTurns.requesterId, requested.requesterId),
      ),
    );
  if (!source) throw changed();
  const [turn] = await tx
    .select()
    .from(agentTurns)
    .where(eq(agentTurns.eventId, source.eventId))
    .for("update");
  if (
    !turn ||
    turn.stoppedAt ||
    (proposing && turn.doneAt) ||
    turn.memberData ||
    turn.tainted ||
    turn.sessionOutputRead ||
    turn.originKind !== "mention" ||
    turn.originRef ||
    turn.taskId ||
    turn.chainId ||
    turn.answeringHopId ||
    turn.returningHopId ||
    turn.userId !== source.requesterId ||
    turn.agentId !== source.agentId ||
    turn.messageId !== source.messageId ||
    turn.conversationId !== source.conversationId ||
    !isPrivateBotChat(turn.conversationKind) ||
    !turn.tools.includes(DELEGATE_TOOL)
  )
    throw changed();
  const [message] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.id, source.messageId),
        eq(messages.conversationId, source.conversationId),
        eq(messages.authorKind, "user"),
        eq(messages.authorId, source.requesterId),
        eq(messages.sessionId, source.sessionId),
        sql`app.delegation_message_current(${messages.id})`,
      ),
    );
  if (
    !message ||
    !(await createConversationAccess(core).isReadable(tx, source.requesterId, source.conversationId))
  )
    throw changed();
  return { source, turn };
}

/** Only the original requester or a frozen signer can enter this projection.
 * The approval service has loaded the row. No route can supply the requester or
 * the lens and we never change tenantOf(tx), including for the vote and audit. */
export async function withDelegation<T>(
  tx: Tx,
  row: ApprovalRow,
  read: (action: DelegatedAction, review: DelegationReview) => Promise<T>,
  lifecycle = false,
) {
  const ctx = tenantOf(tx),
    owner = row.requestedForUserId;
  if (
    row.kind !== DELEGATE_KIND ||
    row.mode !== "server_apply" ||
    !owner ||
    row.organizationId !== ctx.organizationId ||
    !row.requestedByAgentId ||
    !row.eventId
  )
    throw changed();
  if (!lifecycle && ctx.userId !== owner) {
    const [binding] = await tx
      .select({ ids: approvalReviewBindings.eligibleIds })
      .from(approvalReviewBindings)
      .where(
        and(
          eq(approvalReviewBindings.approvalId, row.id),
          eq(approvalReviewBindings.userId, owner),
          isNull(approvalReviewBindings.invalidatedAt),
        ),
      );
    if (!ctx.userId || !binding?.ids.includes(ctx.userId)) throw changed();
  }
  const res = await tx.execute(sql`select current_setting('app.user_id',true) as id`);
  const previous = String(res.rows[0]?.id ?? "");
  if (previous !== owner) await tx.execute(sql`select set_config('app.user_id',${owner},true)`);
  try {
    const [a] = await tx
      .select()
      .from(delegatedActions)
      .where(
        and(
          eq(delegatedActions.id, row.resourceId),
          eq(delegatedActions.approvalId, row.id),
          eq(delegatedActions.agentId, row.requestedByAgentId),
          eq(delegatedActions.requesterId, owner),
          eq(delegatedActions.eventId, row.eventId),
        ),
      );
    if (!a || new Date(a.expiresAt).getTime() !== new Date(row.expiresAt).getTime()) throw changed();
    const review = DelegationReview.parse(a.review);
    if (
      review.actor.id !== a.agentId ||
      review.requester.id !== a.requesterId ||
      review.targetId !== (a.targetId ?? a.reservedId) ||
      review.expiresAt !== new Date(a.expiresAt).toISOString() ||
      (review.change.operation === "create") !== !!a.reservedId
    )
      throw changed();
    return await read(a, review);
  } finally {
    if (previous !== owner) await tx.execute(sql`select set_config('app.user_id',${previous},true)`);
  }
}

export const reviewSubject = (action: DelegatedAction, review: DelegationReview) => ({
  requesterId: action.requesterId,
  agentId: action.agentId,
  unitId: review.unitId,
});
/** Acquire the private stream, original turn and full voter sources before the
 * approval row. The decision rechecks authorization under those locks. */
export async function lockDelegationSources(core: Core, tx: Tx, row: ApprovalRow) {
  await accessible(() =>
    withDelegation(tx, row, async (a) => {
      await core.realtime.lockStreams(tx, [convTopic(a.conversationId)]);
      await lockReviewSources(tx, a.eventId, row.id);
      return true;
    }),
  );
}
export async function accessible<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof HttpError || error instanceof ZodError) return null;
    throw error;
  }
}

export async function liveDelegation(
  core: Core,
  tx: Tx,
  row: ApprovalRow,
  a: DelegatedAction,
  review: DelegationReview,
) {
  if (a.settledAt || a.result) throw changed();
  const { source } = await liveDelegationSource(core, tx, a, false);
  if (source.sessionId !== a.sessionId || source.conversationId !== a.conversationId) throw changed();
  const { mandate, policyRevision, now } = await activeMandate(
    tx,
    a.requesterId,
    a.agentId,
    reviewedScope(review),
    a.mandateId,
  );
  const deadline = new Date(a.expiresAt).getTime();
  if (
    deadline <= now ||
    deadline > new Date(mandate.expiresAt).getTime() ||
    a.mandateRevision !== mandate.revision ||
    policyRevision !== a.policyRevision ||
    review.unitId !== mandate.unitId ||
    review.scopeName !== mandate.scopeName ||
    mandate.actor.name !== review.actor.name ||
    mandate.requester.name !== review.requester.name
  )
    throw changed();
  const state = await delegationReviewState(tx, row, reviewSubject(a, review));
  if (authorityCommitment(mandate, state.commitment) !== a.authorityDigest) throw changed();
  const change = review.change;
  if (change.operation === "create") {
    const [reservation] = await tx
      .select({ id: delegatedTargets.id })
      .from(delegatedTargets)
      .where(
        and(
          eq(delegatedTargets.id, review.targetId),
          eq(delegatedTargets.mandateId, mandate.id),
          eq(delegatedTargets.username, change.username),
          isNull(delegatedTargets.releasedAt),
          sql`${delegatedTargets.expiresAt}>clock_timestamp()`,
        ),
      )
      .for("update");
    if (
      !reservation ||
      String(change.templateVersion) !== a.targetRevision ||
      a.beforeDigest !== digest(null) ||
      !mandate.fields.includes("name") ||
      (change.after.description !== null && !mandate.fields.includes("description"))
    )
      throw changed();
    await reviewedCreation(core, tx, review);
  } else {
    const changes = {
      ...(change.before.name === change.after.name ? {} : { name: change.after.name }),
      ...(change.before.description === change.after.description
        ? {}
        : { description: change.after.description }),
    };
    if (
      (changes.name !== undefined && !mandate.fields.includes("name")) ||
      (changes.description !== undefined && !mandate.fields.includes("description"))
    )
      throw changed();
    const edit = await delegatedConfiguration(tx, a.agentId, a.requesterId, {
      operation: "configure",
      targetId: review.targetId,
      changes,
    });
    if (
      edit.revision !== a.targetRevision ||
      a.beforeDigest !== digest(edit.change.before) ||
      digest(edit.change) !== digest(change) ||
      edit.row.unitId !== review.unitId
    )
      throw changed();
  }
  return state;
}

export async function releaseReservation(tx: Tx, a: DelegatedAction) {
  if (a.reservedId)
    await tx
      .update(delegatedTargets)
      .set({ releasedAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(delegatedTargets.id, a.reservedId),
          eq(delegatedTargets.mandateId, a.mandateId),
          isNull(delegatedTargets.releasedAt),
        ),
      );
}
