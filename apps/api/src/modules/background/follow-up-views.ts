import type { BackgroundListQuery, FollowUpList, FollowUpTerms, FollowUpView } from "@ocw/contracts";
import { backgroundEvidence as E, followUps as F, backgroundOccurrences as Q, type Tx } from "@ocw/db";
import { and, desc, eq, gt, isNotNull } from "drizzle-orm";
import type { BackgroundDeps } from "./access";
import { projectCriteria } from "./evidence-view";
import { followUpClocks } from "./follow-up-clock";
import { type Agreement, followOwner, readAgreement } from "./follow-ups";
import { resolveSource } from "./sources";

export async function followCriteria(tx: Tx, deps: BackgroundDeps, row: Agreement, terms: FollowUpTerms) {
  const { id, revision, agentId, conversationId, confirmedAt } = row;
  const records = await tx
    .select()
    .from(E)
    .where(and(eq(E.followUpId, id), eq(E.revision, revision)));
  return projectCriteria(
    tx,
    deps,
    {
      agentId,
      conversationId,
      ...(confirmedAt ? { followUp: { id, revision, source: terms.source, since: confirmedAt } } : {}),
    },
    terms.criteria,
    records,
  );
}
function iso(at: string | null) {
  return at ? new Date(at).toISOString() : null;
}
export async function followUpView(
  tx: Tx,
  deps: BackgroundDeps,
  id: string,
  now: Date,
): Promise<FollowUpView> {
  const { row, review, model } = await readAgreement(tx, deps, id);
  const { agentId, version, revision, status, lastResult } = row;
  const { source, ...terms } = review.terms;
  const draftDate = source.kind === "date" && !row.confirmedAt;
  const fact = draftDate
    ? { label: source.date, reference: { version: String(revision) } }
    : await resolveSource(tx, deps, agentId, source, {
        followUpId: id,
        revision,
        now,
        ...(row.confirmedAt ? { since: row.confirmedAt } : {}),
      });
  const history = await tx
    .select({ cause: Q.cause, outcome: Q.outcome, at: Q.finishedAt })
    .from(Q)
    .where(and(eq(Q.followUpId, id), isNotNull(Q.outcome), isNotNull(Q.finishedAt)))
    .orderBy(desc(Q.finishedAt), desc(Q.id))
    .limit(20);
  const clocks =
    status === "draft"
      ? followUpClocks(terms, now)
      : { nextReviewAt: iso(row.nextReviewAt), nextReminderAt: iso(row.nextReminderAt) };
  return {
    id,
    agentId,
    version,
    revision,
    status,
    terms,
    model: review.model?.provider === model.provider && review.model.modelId === model.modelId ? model : null,
    actionHash: review.actionHash,
    source: fact ? source : null,
    sourceLabel: fact?.label ?? null,
    sourceLink: fact && "link" in fact ? fact.link : null,
    sourceVersion: fact?.reference?.version ?? null,
    criteria: await followCriteria(tx, deps, row, review.terms),
    ...clocks,
    lastResult,
    history: history.flatMap((h) =>
      h.outcome && h.at ? [{ cause: h.cause, outcome: h.outcome, at: new Date(h.at).toISOString() }] : [],
    ),
  };
}
export async function listFollowUps(
  tx: Tx,
  deps: BackgroundDeps,
  agentId: string,
  { cursor, limit }: BackgroundListQuery,
  now: Date,
): Promise<FollowUpList> {
  const { actor } = await followOwner(tx, deps, agentId);
  const rows = await tx
    .select({ id: F.id })
    .from(F)
    .where(
      and(
        eq(F.userId, actor.userId),
        eq(F.agentId, agentId),
        eq(F.conversationId, actor.conversationId),
        cursor ? gt(F.id, cursor) : undefined,
      ),
    )
    .orderBy(F.id)
    .limit(limit + 1);
  const items: FollowUpView[] = [];
  for (const row of rows.slice(0, limit)) items.push(await followUpView(tx, deps, row.id, now));
  return { items, nextCursor: rows.length > limit ? (items.at(-1)?.id ?? null) : null };
}
