import { type AdaptiveReport, Id } from "@ocw/contracts";
import { adaptiveFeedback, type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { reviewEvent } from "../../lib/delegation-boundary";
import { conflict, notFound } from "../../lib/errors";

type Feedback =
  | { approvalId: string; kind: "changed" | "undone" }
  | { messageId: string; agentId: string; kind: "feedback" };

async function persist(
  core: Core,
  tx: Tx,
  predictionId: string,
  kind: typeof adaptiveFeedback.$inferInsert.kind,
) {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) return false;
  const [row] = await tx
    .insert(adaptiveFeedback)
    .values({ organizationId, ownerId: userId, predictionId, kind })
    .onConflictDoNothing()
    .returning({ id: adaptiveFeedback.id });
  if (!row) return false;
  await core.audit.record(
    tx,
    reviewEvent(kind === "reported" ? "adaptive.report" : "adaptive.hold", {
      resourceId: predictionId,
      requesterId: userId,
      correlationId: row.id,
    }),
  );
  return true;
}

/** Inspected in the existing approval or human reaction transaction. The
 * observation remains a veto even if its live reaction later disappears.
 * The projection carries no chat information into a job or notification. */
export async function recordAdaptiveFeedback(core: Core, tx: Tx, input: Feedback) {
  const { userId } = tenantOf(tx);
  if (!userId) return;
  const match =
    input.kind === "feedback"
      ? sql`r.agent_id=${input.agentId} and (
    a.card_message_id=${input.messageId} or t.reply_message_id=${input.messageId})`
      : sql`p.approval_id=${input.approvalId}`;
  const found = await tx.execute(sql`select p.id from app.adaptive_predictions p
    join app.adaptive_rules r on r.id=p.rule_id
    left join app.approval_requests a on a.id=p.approval_id
    left join app.adaptive_effects e on e.prediction_id=p.id
    left join app.agent_turns t on t.event_id=coalesce(e.event_id,p.event_id)
   where r.requester_id=${userId} and p.retired_review_digest is null and ${match}
   order by r.family_id,p.id`);
  for (const v of found.rows) await persist(core, tx, Id.parse(v.id), input.kind);
  // The 07.31 report is still a live projection. Keep older vetoes separately,
  // including a thumb removed before a future enrollment of the same operation.
  if (input.kind === "feedback") {
    const result = await tx.execute(sql`select app.legacy_lookup_feedback(${input.messageId}) as affected`);
    const affected = z.array(Id).parse(result.rows[0]?.affected ?? []);
    for (const family of affected)
      await core.audit.record(tx, reviewEvent("adaptive.hold", { resourceId: family, requesterId: userId }));
  }
}

type Report = z.infer<typeof AdaptiveReport>;
export async function reportAdaptiveFailure(core: Core, tx: Tx, input: Report) {
  const { userId } = tenantOf(tx);
  const result = await tx.execute(sql`select r.revision from app.adaptive_rules r
    join app.adaptive_predictions p on p.rule_id=r.id
    join app.adaptive_effects e on e.prediction_id=p.id and e.action_digest=p.action_digest
   where r.id=${input.ruleId} and r.requester_id=${userId} and p.mode='automatic'
     and p.id=${input.occurrenceId} and p.action_digest=${input.actionHash}
     and p.retired_review_digest is null and e.result='succeeded' and r.ended_at is null
   for update of r`);
  const row = result.rows[0];
  if (!row) throw notFound("Result unavailable", "lookup_unavailable");
  if (row.revision !== input.revision || !(await persist(core, tx, input.occurrenceId, "reported")))
    throw conflict("Review the current result.", "lookup_changed");
  return { ok: true as const };
}
