import type { BoundedAssessment } from "@ocw/contracts";
import { backgroundOccurrences as Q, type Tx } from "@ocw/db";
import { and, eq, inArray } from "drizzle-orm";
import { HttpError } from "../../lib/errors";
import { activeTaskIn } from "../agent-channel";
import type { BackgroundDeps } from "./access";
import { backgroundNow } from "./clock";
import { verifyEvidence } from "./evidence";
import { ongoing, readAgreement } from "./follow-ups";
import { admitOccurrence, type OccurrenceLease } from "./occurrences";
import { applyReview, deferReview } from "./review";
import { reviewSource } from "./sources";

type Identity = {
  occurrenceId: string;
  eventId: string;
  agentId: string;
  conversationId: string;
  leaseId: string;
};
export type ReviewPort = (tx: Tx, key: Identity) => ReturnType<typeof privateReview>;

/** Called only in the stored requester's transaction, under the organization lock.
 * All three callbacks use the same locked revision and the exact current evidence. */
export async function privateReview(tx: Tx, deps: BackgroundDeps, key: Identity) {
  const [head] = await tx
    .select({ id: Q.followUpId })
    .from(Q)
    .where(and(eq(Q.id, key.occurrenceId), eq(Q.eventId, key.eventId), eq(Q.agentId, key.agentId)));
  if (!head?.id) return null;
  const review = await readAgreement(tx, deps, head.id, true).catch((error) => {
    if (error instanceof HttpError && [403, 404].includes(error.statusCode)) return null;
    throw error;
  });
  if (!review) return null;
  const {
    row,
    review: { terms, model },
    actor,
  } = review;
  if (
    !ongoing(row) ||
    row.conversationId !== key.conversationId ||
    row.agentId !== key.agentId ||
    !row.confirmedAt ||
    terms.assessment !== "private" ||
    !model
  )
    return null;
  const now = backgroundNow(deps.core, actor);
  const [job] = await tx
    .select()
    .from(Q)
    .where(
      and(
        eq(Q.id, key.occurrenceId),
        eq(Q.leaseId, key.leaseId),
        eq(Q.revision, row.revision),
        inArray(Q.state, ["claimed", "admitted"]),
      ),
    )
    .for("update");
  if (!job?.leaseId || job.cause === "pulse") return null;
  const lease: OccurrenceLease = { ...job, leaseId: job.leaseId };
  const deny = (
    reason: "interrupted" | "limit" | "busy" | "model_unavailable" | "source_unavailable",
    cursor?: string,
  ) => deferReview(tx, deps, lease, review, now, reason, cursor);
  const fact = await reviewSource(tx, deps, lease, now);
  if (!fact?.reference || fact.reference.version !== job.sourceVersion) {
    await deny(fact ? "interrupted" : "source_unavailable", fact?.reference?.version);
    return null;
  }
  if (!job.leaseUntil || new Date(job.leaseUntil) <= now) {
    await deny("interrupted");
    return null;
  }
  if (
    await activeTaskIn(tx, { agentId: row.agentId, conversationId: row.conversationId, threadRootId: null })
  ) {
    await deny("busy");
    return null;
  }
  const references = [fact.reference];
  const since = row.confirmedAt;
  const criteria = terms.criteria.filter((c) => c.test === "review").map(({ id, label }) => ({ id, label }));
  if (!criteria.length) {
    await deny("interrupted");
    return null;
  }
  return {
    assignment: terms.objective,
    model,
    criteria,
    references,
    tainted: fact.outside,
    deny,
    admit: () => admitOccurrence(tx, lease, now),
    async accept(result: BoundedAssessment, executionId: string) {
      if (job.state !== "admitted" || result.items.length !== criteria.length) return false;
      for (const item of result.items) {
        if (!criteria.some((c) => c.id === item.criterionId) || item.references.length !== 1) return false;
        if (
          !(await verifyEvidence(
            tx,
            deps,
            {
              agentId: row.agentId,
              conversationId: row.conversationId,
              allowed: references,
              followUp: { id: row.id, revision: row.revision, source: terms.source, since },
            },
            item.references,
          ))
        )
          return false;
      }
      await applyReview(tx, deps, lease, review, fact, now, executionId);
      return true;
    },
  };
}
