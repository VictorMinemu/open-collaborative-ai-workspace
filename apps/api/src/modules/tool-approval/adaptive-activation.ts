import { randomUUID } from "node:crypto";
import {
  ADAPTIVE_LIMITS,
  type AdaptiveActivationDecision,
  AdaptiveActivationPreview,
  adaptiveActivationChoices,
  Id,
  independentAdaptiveSigner,
  privateAction,
} from "@ocw/contracts";
import { adaptiveReviews, type Tx, tenantOf } from "@ocw/db";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import type { Core } from "../../core";
import { reviewEvent } from "../../lib/delegation-boundary";
import { forbidden } from "../../lib/errors";
import { confirmPrivateAction } from "../identity";
import { type AdaptiveRuleRow, adaptiveAdmin, adaptiveChanged, digest } from "./adaptive-identity";
import { liveAdaptiveStatus, lockAdaptiveRule } from "./adaptive-view";

const iso = (instant: Date | string | number) => new Date(instant).toISOString();
type Current = Awaited<ReturnType<typeof liveAdaptiveStatus>>;
function commit(
  row: AdaptiveRuleRow,
  s: Current,
  id: string,
  admin: string,
  session: string,
  expires: string,
  until: string,
) {
  return digest([
    "adaptive.activate",
    1,
    row.organizationId,
    row.id,
    row.revision,
    row.partitionDigest,
    row.disclosureDigest,
    s.series.family.epoch,
    s.series.evidenceDigest,
    s.series.incidents,
    s.series.incidents.length ? "reviewed_incidents" : "verified_history",
    id,
    admin,
    session,
    expires,
    until,
  ]);
}
async function reviewable(core: Core, tx: Tx, input: { ruleId: string; revision: number }) {
  const { organizationId, userId: adminId, sessionId } = tenantOf(tx);
  if (!adminId || !sessionId) throw adaptiveChanged();
  await adaptiveAdmin(tx, adminId);
  const row = await lockAdaptiveRule(tx, input.ruleId, input.revision);
  await adaptiveAdmin(tx, adminId);
  const current = await liveAdaptiveStatus(core, tx, row);
  if (!independentAdaptiveSigner(adminId, row.requesterId, current.identity.reviewers)) throw forbidden();
  const { evidence, incidents, open, now } = current.series;
  if (
    !row.enrolledAt ||
    current.activation ||
    open ||
    evidence.reason !== "eligible" ||
    !evidence.lastAt ||
    incidents.length > 100
  )
    throw adaptiveChanged();
  const latest = Date.parse(evidence.lastAt) + ADAPTIVE_LIMITS.freshHours * 3600000;
  if (latest <= now) throw adaptiveChanged();
  return { organizationId, adminId, sessionId, row, current, latest, now };
}

/** A preview permits no calls. The earlier statistical freshness ceiling is
 * part of the date the administrator sees and signs. */
export async function adaptivePreview(
  core: Core,
  tx: Tx,
  input: { ruleId: string; revision: number; durationDays: number },
) {
  const { organizationId, adminId, sessionId, row, current, latest, now } = await reviewable(core, tx, input);
  const { series, status } = current;
  const id = randomUUID();
  const until = Math.min(latest, now + input.durationDays * 86400000);
  if (until <= now + 1000) throw adaptiveChanged();
  const validUntil = iso(until);
  const expiresAt = iso(Math.min(now + 120000, until - 1));
  const commitment = commit(row, current, id, adminId, sessionId, expiresAt, validUntil);
  await tx.insert(adaptiveReviews).values({
    id,
    createdAt: iso(now),
    organizationId,
    adminId,
    sessionId,
    ruleId: row.id,
    revision: row.revision,
    epoch: series.family.epoch,
    evidenceDigest: series.evidenceDigest,
    commitment,
    incidents: series.incidents.map((v) => v.id),
    validUntil,
    expiresAt,
  });
  await core.audit.record(
    tx,
    reviewEvent("adaptive.preview", {
      resourceId: row.id,
      reviewerId: adminId,
      agentId: row.agentId,
      requesterId: row.requesterId,
      revision: row.revision,
      correlationId: id,
    }),
  );
  return AdaptiveActivationPreview.parse({
    rule: status,
    receipt: { receiptId: id, commitment, expiresAt },
    validUntil,
    evidenceDigest: series.evidenceDigest,
    incidents: series.incidents,
  });
}

export async function activateAdaptiveRule(
  core: Core,
  tx: Tx,
  req: FastifyRequest,
  input: AdaptiveActivationDecision,
) {
  const { adminId, sessionId, row, current, latest, now } = await reviewable(core, tx, input);
  const [preview] = await tx
    .select()
    .from(adaptiveReviews)
    .where(
      and(
        eq(adaptiveReviews.id, input.receiptId),
        eq(adaptiveReviews.ruleId, row.id),
        eq(adaptiveReviews.adminId, adminId),
        eq(adaptiveReviews.sessionId, sessionId),
        isNull(adaptiveReviews.consumedAt),
        gt(adaptiveReviews.expiresAt, sql`clock_timestamp()`),
      ),
    );
  if (
    !preview ||
    preview.revision !== row.revision ||
    preview.commitment !== input.commitment ||
    preview.epoch !== current.series.family.epoch ||
    preview.evidenceDigest !== current.series.evidenceDigest ||
    Date.parse(preview.validUntil) > latest ||
    Date.parse(preview.validUntil) <= now ||
    commit(row, current, preview.id, adminId, sessionId, iso(preview.expiresAt), iso(preview.validUntil)) !==
      input.commitment ||
    digest([...input.acknowledgedIncidents].sort()) !== digest([...preview.incidents].sort()) ||
    input.reason !== (preview.incidents.length ? "reviewed_incidents" : "verified_history")
  )
    throw adaptiveChanged();
  const expected = await privateAction(
    "adaptive.activate",
    row.id,
    row.revision,
    adaptiveActivationChoices(input),
  );
  await confirmPrivateAction(core, req, expected);
  const result = await tx.execute(
    sql`select app.activate_adaptive(${preview.id},${preview.commitment},${preview.evidenceDigest},${input.reason}) as id`,
  );
  const issued = Id.safeParse(result.rows[0]?.id);
  if (!issued.success) throw adaptiveChanged();
  await core.audit.record(
    tx,
    reviewEvent("adaptive.activate", {
      resourceId: issued.data,
      reviewerId: adminId,
      requesterId: row.requesterId,
      agentId: row.agentId,
      targetId: row.id,
      revision: row.revision,
      correlationId: preview.id,
    }),
  );
  const live = await liveAdaptiveStatus(core, tx, row);
  if (live.status.state !== "active" || live.status.activationId !== issued.data) throw adaptiveChanged();
  return live.status;
}
