import { randomUUID } from "node:crypto";
import type { BackgroundCause, PulseOutcome } from "@ocw/contracts";
import { backgroundOccurrences, followUps, pulseEnrollments, pulseLimits, type Tx, tenantOf } from "@ocw/db";
import { and, eq, inArray, lte, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";

const Q = backgroundOccurrences;
export type Occurrence = typeof Q.$inferSelect;
export type OccurrenceLease = Occurrence & { leaseId: string };
export type Enrollment = typeof pulseEnrollments.$inferSelect;
const leaseMs = 60000;
const future = (now: Date, ms = leaseMs) => new Date(now.getTime() + ms).toISOString();
export type BackgroundActor = { organizationId: string; userId: string; agentId: string };
const Due = z.strictObject({
  organization_id: z.uuid(),
  id: z.uuid(),
  kind: z.enum(["pulse", "follow_up", "occurrence", "execution", "helper"]),
});
export type DueKind = z.infer<typeof Due>["kind"];
export type ActorLookup = DueKind;

export async function dueBackground(core: Core, now: Date, limit = 100) {
  // The sole pre-tenant scan returns IDs only. The caller cannot request an owner.
  const { rows } = await core.db.pool.query("select * from app.background_due($1,$2)", [
    Math.min(200, Math.max(1, limit)),
    now.toISOString(),
  ]);
  return z
    .array(Due)
    .max(200)
    .parse(rows)
    .map(({ organization_id, id, kind }) => ({ organizationId: organization_id, id, kind }));
}

export async function resolveActor(
  core: Core,
  organizationId: string,
  kind: ActorLookup,
  id: string,
): Promise<BackgroundActor | null> {
  return core.db.withTenant({ organizationId }, async (tx) => {
    const [actor] = (
      await tx.execute<{ user_id: string; agent_id: string }>(
        sql`select * from app.background_actor(${kind},${id})`,
      )
    ).rows;
    return actor ? { organizationId, userId: actor.user_id, agentId: actor.agent_id } : null;
  });
}

type Identity = {
  agentId: string;
  revision: number;
  slot: string;
  scheduledAt: Date;
  sourceVersion?: string | null;
};
type Review = Identity &
  (
    | { pulseId: string; limitVersion: number; cause: "pulse" }
    | { followUpId: string; cause: BackgroundCause }
  );
/** Called under the agreement lock. One business identity owns the durable event. There
 * is no network dispatch or queue creation between insertion and advancement. */
export async function queueOccurrence(tx: Tx, core: Core, review: Review, now: Date) {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) return null;
  const [row] = await tx
    .insert(Q)
    .values({
      organizationId,
      userId,
      agentId: review.agentId,
      revision: review.revision,
      slot: review.slot,
      scheduledAt: review.scheduledAt.toISOString(),
      cause: review.cause,
      sourceVersion: review.sourceVersion ?? null,
      leaseUntil: future(now),
      ...("pulseId" in review
        ? { pulseId: review.pulseId, limitVersion: review.limitVersion }
        : { followUpId: review.followUpId }),
    })
    .onConflictDoNothing()
    .returning();
  if (!row) return null;
  await core.jobs.sendInTx(tx, "background.review", { organizationId, occurrenceId: row.id });
  return row;
}

export async function claimDuePulse(
  tx: Tx,
  core: Core,
  id: string,
  now: Date,
  advance: (
    enrollment: Enrollment,
    scheduledAt: Date,
    now: Date,
  ) => { slot: string; next: Date; skip?: PulseOutcome; held?: boolean },
) {
  const [e] = await tx.select().from(pulseEnrollments).where(eq(pulseEnrollments.id, id)).for("update");
  if (!e?.enabled || !e.nextDueAt || new Date(e.nextDueAt) > now) return null;
  const scheduledAt = new Date(e.nextDueAt);
  const { slot, next, skip, held } = advance(e, scheduledAt, now);
  if (!(next > now)) throw new Error("Pulse schedule did not advance");
  const [limit] = await tx.select().from(pulseLimits).where(eq(pulseLimits.userId, e.userId));
  if (!limit) return null;
  await tx
    .update(pulseEnrollments)
    .set({
      nextDueAt: next.toISOString(),
      lastSlot: slot,
      ...(skip ? { lastResult: skip, lastCheckedAt: now.toISOString() } : {}),
    })
    .where(and(eq(pulseEnrollments.id, e.id), eq(pulseEnrollments.version, e.version)));
  if (skip || held || slot === e.lastSlot) return null;
  return queueOccurrence(
    tx,
    core,
    {
      agentId: e.agentId,
      pulseId: e.id,
      revision: e.version,
      slot,
      cause: "pulse",
      limitVersion: limit.version,
      scheduledAt,
    },
    now,
  );
}

/** Lock the definition first. An edit or pause wins even if this worker selected a job earlier. */
async function lockDefinition(tx: Tx, row: Occurrence) {
  if (row.pulseId) {
    const [e] = await tx
      .select()
      .from(pulseEnrollments)
      .where(eq(pulseEnrollments.id, row.pulseId))
      .for("update");
    if (!e?.enabled || e.version !== row.revision) return false;
    const [l] = await tx.select().from(pulseLimits).where(eq(pulseLimits.userId, row.userId)).for("share");
    return l?.version === row.limitVersion;
  }
  if (!row.followUpId) return false;
  const [f] = await tx.select().from(followUps).where(eq(followUps.id, row.followUpId)).for("update");
  return f?.revision === row.revision && (f.status === "active" || f.status === "ready");
}

export async function claimOccurrence(tx: Tx, id: string, now: Date): Promise<OccurrenceLease | null> {
  const [head] = await tx.select().from(Q).where(eq(Q.id, id));
  if (!head || !["claimed", "queued"].includes(head.state)) return null;
  if (!(await lockDefinition(tx, head))) {
    await tx
      .update(Q)
      .set({ state: "cancelled", finishedAt: now.toISOString() })
      .where(and(eq(Q.id, id), inArray(Q.state, ["claimed", "queued"])));
    return null;
  }
  const leaseId = randomUUID();
  const [row] = await tx
    .update(Q)
    .set({ state: "claimed", leaseId, leaseUntil: future(now) })
    .where(
      and(
        eq(Q.id, id),
        or(eq(Q.state, "queued"), and(eq(Q.state, "claimed"), lte(Q.leaseUntil, now.toISOString()))),
      ),
    )
    .returning();
  return row ? { ...row, leaseId } : null;
}

function matches(lease: OccurrenceLease) {
  return and(eq(Q.id, lease.id), eq(Q.eventId, lease.eventId), eq(Q.leaseId, lease.leaseId));
}
/** Final local gate before an effect. Use in the same transaction as live entitlement
 * and budget checks. A lost response after this point is never a permission to replay. */
export async function admitOccurrence(tx: Tx, lease: OccurrenceLease, now: Date) {
  if (!(await lockDefinition(tx, lease))) return false;
  const [row] = await tx
    .update(Q)
    .set({ state: "admitted", admittedAt: now.toISOString(), leaseUntil: future(now, 15 * 60_000) })
    .where(and(matches(lease), eq(Q.state, "claimed"), sql`${Q.leaseUntil}>${now.toISOString()}`))
    .returning({ id: Q.id });
  return !!row;
}
export async function completeOccurrence(
  tx: Tx,
  lease: OccurrenceLease,
  outcome: PulseOutcome,
  now: Date,
  resultId?: string,
) {
  const [row] = await tx
    .update(Q)
    .set({ state: "completed", outcome, finishedAt: now.toISOString(), resultId: resultId ?? null })
    .where(and(matches(lease), inArray(Q.state, ["claimed", "admitted"])))
    .returning({ id: Q.id });
  return !!row;
}
export async function reconcileOccurrence(tx: Tx, core: Core, id: string, now: Date) {
  const [row] = await tx
    .select()
    .from(Q)
    .where(and(eq(Q.id, id), lte(Q.leaseUntil, now.toISOString())))
    .for("update");
  if (!row) return null;
  if (row.state === "claimed" || row.state === "queued") {
    await tx
      .update(Q)
      .set({ state: "queued", leaseId: null, leaseUntil: future(now) })
      .where(eq(Q.id, id));
    await core.jobs.sendInTx(tx, "background.review", {
      organizationId: row.organizationId,
      occurrenceId: id,
    });
    return "retry";
  }
  if (row.state !== "admitted") return null;
  await tx
    .update(Q)
    .set({ state: "uncertain", outcome: "interrupted", finishedAt: now.toISOString() })
    .where(eq(Q.id, id));
  return "uncertain";
}
