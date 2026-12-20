import type { PulseOutcome } from "@ocw/contracts";
import { backgroundEvidence as E, followUps as F, backgroundOccurrences as Q, type Tx } from "@ocw/db";
import { and, eq, gt, inArray } from "drizzle-orm";
import { HttpError } from "../../lib/errors";
import { activeTaskIn, deliverPrivateReview, lockOrganizationTasks } from "../agent-channel";
import type { BackgroundDeps } from "./access";
import { checklist } from "./checklist";
import { saveFollowCheck } from "./follow-up-decisions";
import { followUpAttention } from "./follow-up-notices";
import { followCriteria } from "./follow-up-views";
import { type Agreement, noClocks, ongoing, readAgreement } from "./follow-ups";
import {
  type BackgroundActor,
  claimOccurrence,
  completeOccurrence,
  type OccurrenceLease,
} from "./occurrences";
import { livePulse, runPulse } from "./pulse-worker";
import { reviewSource, type SourceFact } from "./sources";

export type Review = Awaited<ReturnType<typeof readAgreement>>;
const pending = (now: Date, cursor: string) => ({
  pendingCursor: cursor,
  pendingAt: new Date(now.getTime() + 5 * 60_000).toISOString(),
});
async function checkParent(tx: Tx, lease: OccurrenceLease, now: Date): Promise<PulseOutcome | null> {
  if (lease.cause !== "pulse") return null;
  const [parent] = await tx
    .select()
    .from(Q)
    .where(
      and(
        eq(Q.id, lease.slot.slice("pulse:".length)),
        eq(Q.agentId, lease.agentId),
        eq(Q.userId, lease.userId),
      ),
    );
  if (!parent?.pulseId || !parent.leaseId || !["admitted", "completed", "claimed"].includes(parent.state))
    return "interrupted";
  return livePulse(tx, { ...parent, leaseId: parent.leaseId }, now);
}
async function finish(
  tx: Tx,
  deps: BackgroundDeps,
  lease: OccurrenceLease,
  row: Agreement,
  now: Date,
  outcome: PulseOutcome,
  changes: Partial<Agreement> = {},
  resultId?: string,
) {
  if (!(await completeOccurrence(tx, lease, outcome, now, resultId))) throw new Error("Stale review");
  await tx
    .update(F)
    .set({ ...changes, lastResult: outcome, lastCheckedAt: now.toISOString() })
    .where(eq(F.id, row.id));
  await deps.core.audit.record(tx, {
    action: changes.status === "closed" ? "background.follow_up_closed" : "background.follow_up_checked",
    actorKind: "system",
    userId: lease.userId,
    agentId: lease.agentId,
    resourceType: "follow_up",
    resourceId: row.id,
    metadata: { revision: row.revision, occurrenceId: lease.id, outcome },
  });
}

export async function reviewChecks(tx: Tx, review: Review, fact: SourceFact) {
  const {
    row,
    review: { terms },
  } = review;
  const prior = await tx
    .select()
    .from(E)
    .where(and(eq(E.followUpId, row.id), eq(E.revision, row.revision)));
  const checks = checklist(terms.criteria, fact, prior);
  const updated = checks.some(
    (c) =>
      !prior.some(
        (p) =>
          p.criterionId === c.criterionId &&
          p.sourceVersion === (c.reference?.version ?? null) &&
          p.outcome === c.outcome,
      ),
  );
  return { checks, updated };
}

/** A model may flag a decision. Only the trusted source predicate and the
 * owner's explicit checklist decisions count towards automatic closure. */
export async function applyReview(
  tx: Tx,
  deps: BackgroundDeps,
  lease: OccurrenceLease,
  review: Review,
  fact: SourceFact,
  now: Date,
  resultId?: string,
) {
  const {
    row,
    review: { terms },
  } = review;
  const { checks, updated } = await reviewChecks(tx, review, fact);
  if (updated)
    for (const check of checks)
      await saveFollowCheck(
        tx,
        row,
        check.criterionId,
        check.outcome,
        check.reference,
        check.humanConfirmed,
        now,
      );
  const views = await followCriteria(tx, deps, row, terms);
  const ready = views.every((c) => c.outcome === "met");
  const close = ready && !terms.requiresApproval.includes("close");
  const attention = !close && (ready || views.some((c) => c.outcome === "review" || c.outcome === "changed"));
  const status = close ? "closed" : ready ? "ready" : "active";
  const outcome = attention ? "needs_review" : updated && fact.reference ? "checked" : "no_change";
  if (!close)
    await followUpAttention(
      tx,
      deps,
      row,
      terms,
      now,
      attention && updated ? `decision:${fact.reference?.version ?? "missing"}` : undefined,
    );
  await finish(
    tx,
    deps,
    lease,
    row,
    now,
    outcome,
    {
      status,
      ...(close ? noClocks : {}),
      ...(updated || row.status !== status ? { version: row.version + 1 } : {}),
    },
    resultId,
  );
}

export async function deferReview(
  tx: Tx,
  deps: BackgroundDeps,
  lease: OccurrenceLease,
  review: Review,
  now: Date,
  reason: "busy" | "interrupted" | "source_unavailable" | "model_unavailable" | "limit",
  cursor?: string,
) {
  const {
    row,
    review: { terms },
  } = review;
  const attention = reason !== "busy" && reason !== row.lastResult ? `${reason}:${lease.id}` : undefined;
  await followUpAttention(tx, deps, row, terms, now, attention);
  const changes =
    reason === "busy" || cursor
      ? pending(now, row.pendingCursor ?? cursor ?? lease.sourceVersion ?? lease.id)
      : {};
  await finish(tx, deps, lease, row, now, reason, changes);
}

async function conduct(tx: Tx, deps: BackgroundDeps, lease: OccurrenceLease, now: Date) {
  if (!lease.followUpId) return;
  await lockOrganizationTasks(tx);
  const invalid = await checkParent(tx, lease, now);
  const review = await readAgreement(tx, deps, lease.followUpId, true);
  const {
    row,
    review: { terms },
  } = review;
  if (!ongoing(row) || !row.confirmedAt || row.revision !== lease.revision || row.agentId !== lease.agentId)
    return;
  const [current] = await tx
    .select()
    .from(Q)
    .where(
      and(
        eq(Q.id, lease.id),
        eq(Q.leaseId, lease.leaseId),
        eq(Q.state, "claimed"),
        gt(Q.leaseUntil, now.toISOString()),
      ),
    )
    .for("update");
  if (!current) return;
  if (invalid) {
    await completeOccurrence(tx, lease, invalid, now);
    return;
  }
  const fact = await reviewSource(tx, deps, lease, now);
  if (!fact) return deferReview(tx, deps, lease, review, now, "source_unavailable");
  const cursor = fact.reference?.version ?? null;
  if (cursor !== lease.sourceVersion)
    return deferReview(tx, deps, lease, review, now, "interrupted", cursor ?? lease.id);
  if (
    await activeTaskIn(tx, { agentId: row.agentId, conversationId: row.conversationId, threadRootId: null })
  )
    return deferReview(tx, deps, lease, review, now, "busy");
  if (terms.assessment === "private" && lease.cause !== "pulse" && fact.reference) {
    const { updated, checks } = await reviewChecks(tx, review, fact);
    if (updated && checks.some((c) => c.outcome === "review")) {
      const { model } = review.review;
      if (
        model &&
        lease.leaseUntil &&
        terms.criteria.some((c) => c.test === "review") &&
        (await deliverPrivateReview(tx, deps, {
          agentId: row.agentId,
          conversationId: row.conversationId,
          followUpId: row.id,
          occurrenceId: lease.id,
          eventId: lease.eventId,
          leaseId: lease.leaseId,
          leaseUntil: lease.leaseUntil,
          model,
          tainted: fact.outside,
        }))
      )
        return;
      return deferReview(tx, deps, lease, review, now, "model_unavailable");
    }
  }
  return applyReview(tx, deps, lease, review, fact, now);
}

export async function reviewOccurrence(deps: BackgroundDeps, actor: BackgroundActor, id: string, now: Date) {
  const { core } = deps;
  const lease = await core.db.withTenant(actor, async (tx) => {
    const [row] = await tx
      .select({ agentId: Q.agentId })
      .from(Q)
      .where(and(eq(Q.id, id), eq(Q.agentId, actor.agentId), eq(Q.userId, actor.userId)));
    return row ? claimOccurrence(tx, id, now) : null;
  });
  if (!lease) return;
  if (lease.pulseId) return runPulse(deps, actor, lease, now);
  try {
    await core.db.withTenant(actor, (tx) => conduct(tx, deps, lease, now));
  } catch (error) {
    if (!(error instanceof HttpError && [403, 404].includes(error.statusCode))) throw error;
    await core.db.withTenant(actor, (tx) =>
      tx
        .update(Q)
        .set({ state: "cancelled", finishedAt: now.toISOString() })
        .where(and(eq(Q.id, id), eq(Q.leaseId, lease.leaseId), inArray(Q.state, ["claimed", "queued"]))),
    );
  }
}
