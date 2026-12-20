import { createHash } from "node:crypto";
import { type AdaptiveEvidence, canonicalJson } from "@ocw/contracts";
import {
  adaptiveClaims,
  adaptiveDecisions,
  adaptiveEffects,
  adaptiveFamilies,
  adaptiveFeedback,
  adaptiveHolds,
  adaptivePredictions,
  adaptiveReleases,
  type adaptiveRules,
  agentToolCalls,
  agentTurns,
  approvalRequests,
  type Tx,
  toolCallApprovals,
} from "@ocw/db";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { sha256Hex } from "../../lib/crypto";
import { forbidden } from "../../lib/errors";
import { type AdaptiveObservation, adaptiveAccumulator } from "./adaptive-evidence";

type Enrollment = typeof adaptiveRules.$inferSelect;
const time = (value: Date | string | null) => (value ? new Date(value).getTime() : 0);
const iso = (value: Date | string) => new Date(value).toISOString();

export const emptyEvidence = (reason: AdaptiveEvidence["reason"]): AdaptiveEvidence => ({
  reason,
  cases: 0,
  dates: 0,
  reviewers: 0,
  firstAt: null,
  lastAt: null,
  lowerBound: null,
});
export async function adaptiveClock(tx: Tx) {
  const t = await tx.execute(sql`select floor(extract(epoch from clock_timestamp())*1000)::bigint as ms`);
  const now = Number(t.rows[0]?.ms);
  if (!Number.isSafeInteger(now) || now < 1) throw forbidden();
  return now;
}
/** Decisions on the original advisory path cannot contribute a success or be erased by a rename.
 * A matching safety hold or negative feedback on a different, mandatory gate cannot be released here. */
async function legacyIncident(tx: Tx, r: Enrollment) {
  const incidents = await tx.execute(sql`select exists(
   select 1 from app.approval_requests a
   join app.tool_call_approvals t on t.organization_id=a.organization_id and t.id=a.resource_id
   left join app.adaptive_predictions p on p.organization_id=a.organization_id and p.approval_id=a.id
   where a.organization_id=${r.organizationId} and a.kind='tool.call' and a.requested_by_agent_id=${r.agentId}
     and a.requested_for_user_id=${r.requesterId} and t.source_kind='mcp' and t.tool ~ '^m[0-9a-f]{8}__read_record$'
     and p.id is null and (a.shadow_reason in ('external_feedback','incidents') or a.status in ('denied','failed')
       or a.undone_at is not null or a.reported_edited_at is not null
       or exists(select from app.agent_tool_calls c where c.organization_id=a.organization_id and c.approval_id=a.id
          and c.decision='allowed' and c.status in ('error','blocked'))
       or exists(select from app.message_reactions v join app.messages m on m.id=v.message_id and m.organization_id=v.organization_id
         where v.organization_id=a.organization_id and v.member_kind='user' and v.member_id=a.requested_for_user_id
         and v.emoji='👎' and m.deleted_at is null and m.author_kind='agent' and m.author_id=a.requested_by_agent_id
         and (v.message_id=a.card_message_id or exists(
           select from app.agent_tool_calls c join app.agent_turns e on e.organization_id=c.organization_id and e.event_id=c.event_id
           where c.approval_id=a.id and c.organization_id=a.organization_id and e.reply_message_id=v.message_id))))
 ) held`);
  return incidents.rows[0]?.held !== false;
}

const p = adaptivePredictions,
  d = adaptiveDecisions,
  e = adaptiveEffects,
  a = approvalRequests,
  c = agentToolCalls;
async function page(tx: Tx, rule: Enrollment, cursor: { at: string; id: string } | null) {
  return tx
    .select({
      prediction: p,
      decision: d,
      effect: e,
      cursorAt: sql<string>`${p.createdAt}::text`,
      callOK: sql<boolean>`coalesce(${c.userId}=${rule.requesterId} and ${c.agentId}=${rule.agentId} and
      ${c.sourceKind}='mcp' and ${c.sourceId}=${rule.installationId} and ${c.decision}='allowed' and ${c.status}='ok'
      and ${c.eventId}=${e.eventId} and ${c.completedAt} is not null and ${c.completedAt}<=${e.createdAt}
      and ${c.approvalId} is not distinct from ${p.approvalId},false)`,
      accepted: sql<boolean>`coalesce(${a.kind}='tool.call' and ${a.status}='applied' and ${a.consumedAt} is not null
      and ${a.actionHash}=${p.actionDigest} and ${a.decidedBy}=${d.reviewerId} and ${a.eventId}=${p.eventId}
      and ${toolCallApprovals.actionHash}=${a.actionHash} and ${toolCallApprovals.sourceId}=${rule.installationId}
      and ${a.cardMessageId}=${agentTurns.messageId},false)`,
      negative: sql<boolean>`exists(select from ${adaptiveFeedback} f where f.prediction_id=${p.id})`,
      undone: a.undoneAt,
      edited: a.reportedEditedAt,
    })
    .from(p)
    .leftJoin(d, eq(d.predictionId, p.id))
    .leftJoin(e, eq(e.predictionId, p.id))
    .leftJoin(c, eq(c.id, e.executionId))
    .leftJoin(agentTurns, eq(agentTurns.eventId, c.eventId))
    .leftJoin(a, eq(a.id, p.approvalId))
    .leftJoin(toolCallApprovals, eq(toolCallApprovals.id, a.resourceId))
    .where(
      and(
        eq(p.ruleId, rule.id),
        eq(p.partitionDigest, rule.partitionDigest),
        cursor ? sql`(${p.createdAt},${p.id})>(${cursor.at}::timestamptz,${cursor.id}::uuid)` : undefined,
      ),
    )
    .orderBy(p.createdAt, p.id)
    .limit(256);
}
type Sample = Awaited<ReturnType<typeof page>>[number];
/** A closed, retained review has no live grant or claim. Verify the immutable
 * receipt against all three event IDs and times and the completed execution.
 * The application role cannot insert or update any of these facts. */
function retiredReceipt(r: Sample) {
  const { decision, effect, prediction } = r;
  if (!decision || !effect?.executionId || !prediction.retiredReviewDigest || prediction.approvalId)
    return false;
  const receipt = sha256Hex(
    canonicalJson([
      "closed.lookup",
      1,
      prediction.organizationId,
      prediction.ruleId,
      prediction.partitionDigest,
      prediction.id,
      prediction.eventId,
      prediction.actionDigest,
      prediction.occurrenceDigest,
      time(prediction.createdAt),
      decision.id,
      decision.reviewerId,
      decision.decisionMs,
      decision.outcome,
      time(decision.createdAt),
      effect.id,
      effect.eventId,
      effect.executionId,
      effect.result,
      time(effect.createdAt),
    ]),
  );
  return receipt === prediction.retiredReviewDigest;
}
function readSample(r: Sample): AdaptiveObservation {
  const { decision, effect, prediction } = r;
  const automatic = prediction.mode === "automatic";
  const resolved =
    effect?.actionDigest === prediction.actionDigest &&
    r.callOK &&
    (automatic || (decision?.actionDigest === prediction.actionDigest && (r.accepted || retiredReceipt(r))));
  return {
    predictionId: prediction.id,
    partition: prediction.partitionDigest,
    mode: prediction.mode,
    eligible: prediction.eligible && prediction.reason === "eligible",
    predictedAt: time(prediction.createdAt),
    decisionId: decision?.id ?? null,
    approverId: decision?.reviewerId ?? "",
    decidedAt: time(decision?.createdAt ?? null),
    decisionMs: decision?.decisionMs ?? 0,
    completionId: effect?.id ?? null,
    at: time(effect?.createdAt ?? null),
    approved: automatic || !decision || decision.outcome === "approved",
    negative: r.negative,
    undone: !!r.undone,
    edited: !!r.edited,
    external: false,
    execution: !effect ? "unknown" : resolved && effect.result === "succeeded" ? "ok" : "error",
  };
}

/** Read only while holding the family and policy guards under the owner projection.
 * No LIMIT on the population. The cursor retains sub-millisecond precision.
 * Only distinct UTC dates and at most eight reviewer IDs survive each page. */
export async function adaptiveSeries(
  tx: Tx,
  rule: Enrollment,
  reviewers: readonly string[],
  now: number,
  ownClaim?: string,
) {
  const [family] = await tx.select().from(adaptiveFamilies).where(eq(adaptiveFamilies.id, rule.familyId));
  if (!family || family.requesterId !== rule.requesterId || family.agentId !== rule.agentId)
    throw forbidden();
  const [latest] = await tx
    .select()
    .from(adaptiveHolds)
    .where(eq(adaptiveHolds.familyId, rule.familyId))
    .orderBy(desc(adaptiveHolds.createdAt), desc(adaptiveHolds.id))
    .limit(1);
  const outstanding = await tx
    .select({ row: adaptiveHolds })
    .from(adaptiveHolds)
    .leftJoin(adaptiveReleases, eq(adaptiveReleases.holdId, adaptiveHolds.id))
    .where(and(eq(adaptiveHolds.familyId, rule.familyId), isNull(adaptiveReleases.id)))
    .orderBy(adaptiveHolds.createdAt, adaptiveHolds.id)
    .limit(101);
  const incidents = outstanding.map(({ row }) => ({
    id: row.id,
    at: iso(row.createdAt),
    reason: row.reason,
  }));
  const [open] = await tx
    .select()
    .from(adaptiveClaims)
    .where(and(eq(adaptiveClaims.familyId, rule.familyId), isNull(adaptiveClaims.settledAt)))
    .limit(1);
  const veto =
    outstanding.length > 100 ||
    outstanding.some(({ row }) => !row.releasable) ||
    (await legacyIncident(tx, rule));
  const state = adaptiveAccumulator({
    now,
    enrolledAt: time(rule.enrolledAt),
    partition: rule.partitionDigest,
    requesterId: rule.requesterId,
    reviewers,
    lastIncidentAt: latest ? time(latest.createdAt) : null,
  });
  const fingerprint = createHash("sha256").update(
    canonicalJson([rule.partitionDigest, rule.revision, rule.enrolledAt, family.epoch, incidents]),
  );
  let cursor: { at: string; id: string } | null = null;
  let ownPending = false;
  for (;;) {
    const batch = await page(tx, rule, cursor);
    for (const row of batch) {
      if (
        ownClaim &&
        open?.id === ownClaim &&
        row.prediction.id === open.predictionId &&
        !row.effect &&
        row.prediction.mode === "automatic"
      ) {
        ownPending = true;
        continue;
      }
      const item = readSample(row);
      state.observe(item);
      fingerprint.update(canonicalJson([row.prediction.occurrenceDigest, row.prediction.actionDigest, item]));
    }
    const last = batch.at(-1);
    if (!last || batch.length < 256) break;
    cursor = { at: last.cursorAt, id: last.prediction.id };
  }
  const evidence = state.result();
  if (!rule.enrolledAt) evidence.reason = "not_enrolled";
  else if (rule.endedAt || rule.suspendedAt) evidence.reason = "suspended";
  else if (veto) evidence.reason = "veto";
  else if ((open && !ownPending) || (ownClaim && !ownPending)) evidence.reason = "unresolved";
  // The signed commitment covers the immutable facts. Continuous decay is
  // recalculated at use and may disqualify a rule without another observation.
  const evidenceDigest = fingerprint
    .update(canonicalJson([evidence.reason, evidence.cases, evidence.dates, evidence.reviewers]))
    .digest("hex");
  return { family, evidence, evidenceDigest, incidents, latest, open, now };
}
export type AdaptiveSeries = Awaited<ReturnType<typeof adaptiveSeries>>;
