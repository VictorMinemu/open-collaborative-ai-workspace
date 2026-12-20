import {
  AdaptiveOutcome,
  type AdaptiveReason,
  AdaptiveStatus,
  independentAdaptiveSigner,
} from "@ocw/contracts";
import {
  adaptiveActivations,
  adaptiveDecisions,
  adaptiveEffects,
  adaptiveFeedback,
  adaptivePredictions,
  adaptiveReviewers,
  adaptiveRules,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { adaptiveClock, adaptiveSeries, emptyEvidence } from "../approval";
import { delegationController } from "../organization";
import { disclosure } from "./adaptive-enrollment";
import {
  type AdaptiveRuleRow,
  adaptiveAdmin,
  adaptiveChanged,
  currentAdaptiveRule,
  lockAdaptiveSources,
  noLookup,
  reviewPerson,
} from "./adaptive-identity";

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

/** The evidence ledger stays private to the requester. A current administrator
 * can inspect only a submitted rule's aggregate. Never return individual cases. */
async function aggregate(tx: Tx, row: AdaptiveRuleRow, reviewers: string[], now: number, ownClaim?: string) {
  const context = tenantOf(tx);
  if (!context.userId || context.organizationId !== row.organizationId) throw noLookup();
  if (context.userId === row.requesterId) return adaptiveSeries(tx, row, reviewers, now, ownClaim);
  await adaptiveAdmin(tx, context.userId);
  await tx.execute(sql`select set_config('app.user_id',${row.requesterId},true)`);
  try {
    return await adaptiveSeries(tx, row, reviewers, now);
  } finally {
    await tx.execute(sql`select set_config('app.user_id',${context.userId},true)`);
  }
}
export async function lockAdaptiveRule(tx: Tx, id: string, revision: number) {
  const { userId } = tenantOf(tx);
  if (!userId) throw noLookup();
  await lockAdaptiveSources(tx, [userId]);
  const [row] = await tx.select().from(adaptiveRules).where(eq(adaptiveRules.id, id)).for("update");
  if (!row) throw noLookup();
  if (row.revision !== revision || row.endedAt) throw adaptiveChanged();
  return row;
}

export async function liveAdaptiveStatus(core: Core, tx: Tx, row: AdaptiveRuleRow, ownClaim?: string) {
  const identity = await currentAdaptiveRule(core, tx, row);
  if (identity.mandatory) throw adaptiveChanged();
  const now = await adaptiveClock(tx);
  const series = await aggregate(
    tx,
    row,
    identity.reviewers.map((v) => v.id),
    now,
    ownClaim,
  );
  const [activation] = await tx
    .select()
    .from(adaptiveActivations)
    .where(and(eq(adaptiveActivations.ruleId, row.id), isNull(adaptiveActivations.endedAt)));
  const expired = !!activation && new Date(activation.expiresAt).getTime() <= now;
  const owner =
    activation &&
    independentAdaptiveSigner(activation.approvedBy, row.requesterId, identity.reviewers) &&
    (await delegationController(tx, activation.approvedBy, "tool_approval.manage"))
      ? await reviewPerson(tx, activation.approvedBy)
      : null;
  const current = activation && !expired && owner && activation.epoch === series.family.epoch;
  const { evidence, latest, incidents } = series;
  const active = !!current && evidence.reason === "eligible" && !incidents.length;
  const held = !!incidents.length || !!(activation && !active) || evidence.reason === "veto";
  const holdReason: AdaptiveReason | null = expired
    ? "expired"
    : activation && !current
      ? "changed"
      : (incidents.at(-1)?.reason ?? (held ? evidence.reason : null));
  // Below five, never show a subset or a reviewer count. Owners may still
  // check the number of their own completed invocations.
  const small = evidence.cases < 5;
  const admin = tenantOf(tx).userId !== row.requesterId;
  const status = AdaptiveStatus.parse({
    ...disclosure(row, identity),
    state: row.endedAt
      ? "ended"
      : !row.enrolledAt
        ? "proposed"
        : active
          ? "active"
          : held
            ? "held"
            : "learning",
    evidence: small ? { ...emptyEvidence(evidence.reason), cases: admin ? 0 : evidence.cases } : evidence,
    enrolledAt: iso(row.enrolledAt),
    activatedAt: iso(activation?.createdAt),
    activationId: activation?.id ?? null,
    activationReason: activation?.reason ?? null,
    expiresAt: iso(activation?.expiresAt),
    approvedBy: owner,
    heldAt: held ? iso(expired ? activation?.expiresAt : latest?.createdAt) : null,
    holdReason,
  });
  return { status, series, identity, activation };
}

/** Keep the removal operation available when names, destination, permissions
 * or membership have changed. Never describe newly resolved replacement data. */
async function staleStatus(tx: Tx, row: AdaptiveRuleRow) {
  const roster = await tx
    .select({ id: adaptiveReviewers.reviewerId })
    .from(adaptiveReviewers)
    .where(eq(adaptiveReviewers.ruleId, row.id))
    .orderBy(asc(adaptiveReviewers.position));
  return AdaptiveStatus.parse({
    ruleId: row.id,
    revision: row.revision,
    requester: { id: row.requesterId, name: "Member unavailable" },
    agent: { id: row.agentId, name: "Bot unavailable" },
    reviewers: roster.map(({ id }) => ({ id, name: "Reviewer unavailable" })),
    installation: "Installation unavailable",
    destination: "Destination unavailable",
    operation: "read_record",
    arguments: { id: row.recordId },
    commitment: row.disclosureDigest,
    state: "held",
    evidence: emptyEvidence("changed"),
    enrolledAt: iso(row.enrolledAt),
    activatedAt: null,
    activationId: null,
    activationReason: null,
    expiresAt: null,
    approvedBy: null,
    heldAt: iso(row.suspendedAt),
    holdReason: "changed",
  });
}

export async function adaptiveList(core: Core, tx: Tx, viewer: string, admin: boolean) {
  await lockAdaptiveSources(tx, [viewer]);
  if (admin) await adaptiveAdmin(tx, viewer);
  const rows = await tx
    .select()
    .from(adaptiveRules)
    .where(and(isNull(adaptiveRules.endedAt), admin ? undefined : eq(adaptiveRules.requesterId, viewer)))
    .orderBy(desc(adaptiveRules.createdAt), asc(adaptiveRules.id))
    .limit(100);
  const items: AdaptiveStatus[] = [];
  for (const row of rows) {
    try {
      items.push((await liveAdaptiveStatus(core, tx, row)).status);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      items.push(await staleStatus(tx, row));
    }
  }
  return { items };
}
export async function adaptiveOutcomes(tx: Tx, viewer: string, ruleId: string) {
  const [row] = await tx
    .select()
    .from(adaptiveRules)
    .where(and(eq(adaptiveRules.id, ruleId), eq(adaptiveRules.requesterId, viewer)));
  if (!row) throw noLookup();
  const p = adaptivePredictions,
    e = adaptiveEffects,
    d = adaptiveDecisions;
  const results = await tx
    .select({
      id: p.id,
      at: p.createdAt,
      mode: p.mode,
      actionHash: p.actionDigest,
      result: e.result,
      decision: d.outcome,
      reported: sql<boolean>`exists(select from ${adaptiveFeedback} f where f.prediction_id=${p.id} and f.kind='reported')`,
    })
    .from(p)
    .leftJoin(e, eq(e.predictionId, p.id))
    .leftJoin(d, eq(d.predictionId, p.id))
    .where(and(eq(p.ruleId, row.id), isNull(p.retiredReviewDigest)))
    .orderBy(desc(p.createdAt), desc(p.id))
    .limit(100);
  return {
    items: results.map((v) =>
      AdaptiveOutcome.parse({
        ruleId: row.id,
        revision: row.revision,
        occurrenceId: v.id,
        actionHash: v.actionHash,
        at: iso(v.at),
        mode: v.mode,
        result: v.result ?? (v.decision === "denied" ? "denied" : "pending"),
        reported: v.reported,
      }),
    ),
  };
}
