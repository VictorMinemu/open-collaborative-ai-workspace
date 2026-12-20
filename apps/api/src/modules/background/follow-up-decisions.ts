import type { CheckedReference, FollowUpDecision } from "@ocw/contracts";
import { backgroundEvidence as E, followUps as F, type Tx } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import { backgroundRequest } from "../../lib/background-request";
import type { BackgroundDeps } from "./access";
import { followUpClocks } from "./follow-up-clock";
import { followCriteria, followUpView } from "./follow-up-views";
import {
  type Agreement,
  agreementHash,
  auditAgreement,
  cancelReviews,
  changed,
  noClocks,
  ongoing,
  readAgreement,
  reviewModel,
} from "./follow-ups";
import { queueOccurrence } from "./occurrences";
import { resolveSource } from "./sources";

export async function saveFollowCheck(
  tx: Tx,
  row: Agreement,
  criterionId: string,
  outcome: "pending" | "review" | "met",
  ref: CheckedReference | null,
  humanConfirmed: boolean,
  now: Date,
) {
  const { organizationId, userId, agentId, revision, id: followUpId } = row;
  const result = {
    outcome,
    references: ref ? [ref] : [],
    checkedAt: now.toISOString(),
    sourceVersion: ref?.version ?? null,
    humanConfirmed,
  };
  await tx
    .insert(E)
    .values({ organizationId, userId, agentId, revision, followUpId, criterionId, ...result })
    .onConflictDoUpdate({
      target: [E.organizationId, E.followUpId, E.revision, E.criterionId],
      set: { ...result, version: sql`${E.version}+1` },
    });
}
export async function confirmFollowUp(
  tx: Tx,
  deps: BackgroundDeps,
  id: string,
  input: FollowUpDecision,
  now: Date,
) {
  const request = await backgroundRequest(tx, input.requestId, "follow_up.decide", { id, ...input });
  if (request.previous) return followUpView(tx, deps, request.previous, now);
  const { row, review } = await readAgreement(tx, deps, id, true);
  const { terms } = review;
  const { action } = input;
  if (row.version !== input.expectedVersion || row.status === "closed" || row.status === "stopped")
    throw changed();
  const changes: Partial<Agreement> = { version: row.version + 1 };
  if (action === "stop" || action === "pause") {
    if (action === "pause" && !ongoing(row)) throw changed();
    await cancelReviews(tx, deps, row, now);
    Object.assign(changes, noClocks, { status: action === "pause" ? "paused" : "stopped" });
  } else if (action === "confirm") {
    if (
      row.status !== "draft" ||
      review.actionHash !== input.actionHash ||
      (await agreementHash(tx, deps, row, terms)) !== review.actionHash
    )
      throw changed();
    if (terms.source.kind === "board") {
      const initial = await resolveSource(tx, deps, row.agentId, terms.source, { lock: true });
      if (!initial?.reference) throw changed();
      changes.lastCursor = initial.reference.version;
    }
    Object.assign(changes, followUpClocks(terms, now), { confirmedAt: now.toISOString(), status: "active" });
  } else {
    if (!row.confirmedAt || (action === "resume" ? row.status !== "paused" : !ongoing(row))) throw changed();
    const { agentId, revision } = row;
    const fact = await resolveSource(tx, deps, agentId, terms.source, {
      followUpId: id,
      revision,
      now,
      since: row.confirmedAt,
      lock: true,
    });
    if (!fact) throw changed();
    if (action === "resume" || action === "review") {
      const model = await reviewModel(tx, deps, agentId, terms);
      if (model?.provider !== review.model?.provider || model?.modelId !== review.model?.modelId)
        throw changed();
      if (action === "resume") Object.assign(changes, followUpClocks(terms, now), { status: "active" });
      else
        await queueOccurrence(
          tx,
          deps.core,
          {
            agentId,
            revision,
            followUpId: id,
            cause: "manual",
            scheduledAt: now,
            slot: input.requestId,
            sourceVersion: fact.reference?.version ?? null,
          },
          now,
        );
    } else {
      if (input.action === "criterion") {
        const criterion = terms.criteria.find((c) => c.id === input.criterionId);
        if (criterion?.test !== "review" || !fact.reference || fact.reference.version !== input.sourceVersion)
          throw changed();
        await saveFollowCheck(
          tx,
          row,
          input.criterionId,
          input.met ? "met" : "pending",
          fact.reference,
          true,
          now,
        );
      }
      const criteria = await followCriteria(tx, deps, row, terms);
      const ready = criteria.every((c) => c.outcome === "met");
      if (action === "close") {
        if (!ready) throw changed();
        await cancelReviews(tx, deps, row, now);
        Object.assign(changes, noClocks, { status: "closed" });
      } else changes.status = ready ? "ready" : "active";
    }
  }
  const [updated] = await tx.update(F).set(changes).where(eq(F.id, id)).returning();
  if (!updated) throw changed();
  await auditAgreement(tx, deps, updated, action);
  await request.save(id);
  return followUpView(tx, deps, id, now);
}
