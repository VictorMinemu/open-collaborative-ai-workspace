import type { FollowUpCreate, FollowUpEdit, FollowUpTerms } from "@ocw/contracts";
import {
  agents,
  conversations,
  followUps as F,
  backgroundOccurrences as Q,
  followUpRevisions as R,
  type Tx,
} from "@ocw/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { backgroundRequest } from "../../lib/background-request";
import { canonicalHash } from "../../lib/canonical-json";
import { conflict, notFound } from "../../lib/errors";
import { cancelPrivateEvents, isOneHumanDm } from "../agent-channel";
import { checkAutomationModel } from "../automation";
import { dmKey, evidenceConversation } from "../chat";
import { type BackgroundDeps, requireOwner } from "./access";
import { resolveSource } from "./sources";

export type Agreement = typeof F.$inferSelect;
export const changed = () =>
  conflict("The follow-up or its source changed. Review the current terms.", "follow_up_changed");
export const ongoing = (row: Agreement) => row.status === "active" || row.status === "ready";
export async function followOwner(tx: Tx, deps: BackgroundDeps, agentId: string, expectedChat?: string) {
  const { organizationId, userId, bot } = await requireOwner(tx, deps, agentId, deps.req);
  const [chat] = await tx
    .select({ id: conversations.id })
    .from(conversations)
    .where(and(eq(conversations.dmKey, dmKey(agentId, userId)), isNull(conversations.archivedAt)));
  if (
    !chat ||
    (expectedChat && expectedChat !== chat.id) ||
    !(await isOneHumanDm(tx, chat.id, userId)) ||
    !(await evidenceConversation(
      tx,
      deps.core,
      { conversationId: chat.id, agentId, userIds: [userId], unbounded: false },
      chat.id,
    ))
  )
    throw notFound();
  return {
    actor: { organizationId, userId, agentId, conversationId: chat.id },
    model: { provider: bot.modelProvider, modelId: bot.modelId },
  };
}
export async function readAgreement(tx: Tx, deps: BackgroundDeps, id: string, lock = false) {
  const q = tx
    .select({ row: F, review: R })
    .from(F)
    .innerJoin(R, and(eq(F.id, R.followUpId), eq(F.revision, R.revision)))
    .where(eq(F.id, id));
  const [agreement] = await (lock ? q.for("update", { of: F }) : q);
  if (!agreement) throw notFound();
  const { row } = agreement;
  const owner = await followOwner(tx, deps, row.agentId, row.conversationId);
  return { ...agreement, ...owner };
}
export async function reviewModel(tx: Tx, deps: BackgroundDeps, agentId: string, terms: FollowUpTerms) {
  if (terms.assessment !== "private") return null;
  await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, agentId)).for("share");
  const { model } = await followOwner(tx, deps, agentId);
  if (!(await checkAutomationModel(deps.core, tx, { agentId, model })).ok)
    throw conflict("Choose an available model before confirming.", "model_unavailable");
  return model;
}
export async function agreementHash(tx: Tx, deps: BackgroundDeps, row: Agreement, terms: FollowUpTerms) {
  const { id, organizationId, userId, agentId, conversationId, revision } = row;
  const model = await reviewModel(tx, deps, agentId, terms);
  const fact =
    terms.source.kind === "date"
      ? null
      : await resolveSource(tx, deps, agentId, terms.source, { lock: true });
  if (!fact && terms.source.kind !== "date") return null;
  // A new receipt must never invalidate the subscription to a feed. A board
  // card, however, is a specific record whose reviewed version matters.
  const card = terms.source.kind === "board" ? fact?.reference : null;
  return canonicalHash({ organizationId, userId, agentId, conversationId, id, revision, terms, model, card });
}
export async function auditAgreement(tx: Tx, deps: BackgroundDeps, row: Agreement, action: string) {
  await deps.core.audit.record(tx, {
    action: `background.follow_up_${action}`,
    actorKind: "user",
    actorId: row.userId,
    userId: row.userId,
    agentId: row.agentId,
    resourceType: "follow_up",
    resourceId: row.id,
    metadata: { revision: row.revision, version: row.version, conversationId: row.conversationId },
  });
}
export async function cancelReviews(tx: Tx, deps: BackgroundDeps, row: Agreement, now: Date) {
  const cancelled = await tx
    .update(Q)
    .set({ state: "cancelled", finishedAt: now.toISOString(), leaseUntil: null, leaseId: null })
    .where(and(eq(Q.followUpId, row.id), inArray(Q.state, ["queued", "claimed", "admitted"])))
    .returning({ eventId: Q.eventId });
  await cancelPrivateEvents(
    tx,
    deps.core,
    cancelled.map((q) => q.eventId),
    now,
  );
}
export const noClocks = { nextReviewAt: null, nextReminderAt: null, pendingCursor: null, pendingAt: null };
const sourceFields = ({ source }: FollowUpTerms) => ({
  sourceKind: source.kind,
  sourceId: source.kind === "date" ? null : source.id,
});
async function saveRevision(tx: Tx, deps: BackgroundDeps, row: Agreement, terms: FollowUpTerms) {
  const actionHash = await agreementHash(tx, deps, row, terms);
  if (!actionHash) throw notFound();
  const { id: followUpId, organizationId, userId, agentId, revision } = row;
  await tx.insert(R).values({
    followUpId,
    organizationId,
    userId,
    agentId,
    revision,
    terms,
    actionHash,
    model: await reviewModel(tx, deps, agentId, terms),
  });
  await auditAgreement(tx, deps, row, revision === 1 ? "drafted" : "revised");
}
export async function createFollowUp(tx: Tx, deps: BackgroundDeps, agentId: string, input: FollowUpCreate) {
  const { actor } = await followOwner(tx, deps, agentId);
  const request = await backgroundRequest(tx, input.requestId, "follow_up.create", { agentId, ...input });
  if (request.previous) return request.previous;
  const [row] = await tx
    .insert(F)
    .values({ ...actor, ...sourceFields(input.terms) })
    .returning();
  if (!row) throw changed();
  await saveRevision(tx, deps, row, input.terms);
  await request.save(row.id);
  return row.id;
}
export async function reviseFollowUp(
  tx: Tx,
  deps: BackgroundDeps,
  id: string,
  input: FollowUpEdit,
  now: Date,
) {
  const request = await backgroundRequest(tx, input.requestId, "follow_up.edit", { id, ...input });
  if (request.previous) return request.previous;
  const { row } = await readAgreement(tx, deps, id, true);
  if (row.version !== input.expectedVersion || row.status === "stopped" || row.status === "closed")
    throw changed();
  await cancelReviews(tx, deps, row, now);
  const [next] = await tx
    .update(F)
    .set({
      ...sourceFields(input.terms),
      ...noClocks,
      version: row.version + 1,
      revision: row.revision + 1,
      status: "draft",
      confirmedAt: null,
      lastReminderAt: null,
      lastCheckedAt: null,
      lastResult: null,
      lastCursor: null,
    })
    .where(eq(F.id, id))
    .returning();
  if (!next) throw changed();
  await saveRevision(tx, deps, next, input.terms);
  await request.save(id);
  return id;
}
