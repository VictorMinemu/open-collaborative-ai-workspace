import { PulseBalance, type PulseOutcome } from "@ocw/contracts";
import {
  agents,
  pulseDays as D,
  pulseEnrollments as E,
  pulseLimits as L,
  backgroundOccurrences as Q,
  pulseReservations as R,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { checkAutomationModel } from "../automation";
import {
  consumeTurn,
  effectiveDailyLimit,
  loadPolicy,
  nextResetAt,
  readCapabilities,
  utcDay,
} from "../bot-capabilities";
import { type PulseBound, type PulseUnits, pulseReceipt, resolvePulseBound } from "../model-gateway";
import { admitOccurrence, type OccurrenceLease } from "./occurrences";
import { pricedMicros, pulseMeterHash, quotePulse } from "./pulse-quote";
import { pulseAdmission } from "./pulse-window";

// Lock order for admission: definition, shared ceiling, live bot, owner day,
// occurrence. Settlement also locks the owner day before a reservation.
export async function pulseBalance(tx: Tx, now: Date) {
  const [limit] = await tx.select().from(L).limit(1);
  const [daily] = await tx
    .select()
    .from(D)
    .where(eq(D.day, utcDay(now)));
  const [unknown] = await tx.select({ id: R.generationId }).from(R).where(eq(R.state, "uncertain")).limit(1);
  return PulseBalance.parse({
    dailyMicros: limit?.dailyMicros ?? 0,
    reservedMicros: daily?.heldMicros ?? 0,
    spentMicros: daily?.spentMicros ?? 0,
    uncertain: !!unknown,
    resetAt: nextResetAt(now),
  });
}
export async function canSetPulseLimit(tx: Tx, now: Date, amount: number) {
  if (!Number.isSafeInteger(amount) || amount < 0) return false;
  await tx.select().from(L).for("update");
  const [daily] = await tx
    .select()
    .from(D)
    .where(eq(D.day, utcDay(now)))
    .for("update");
  return !daily || daily.spentMicros + daily.heldMicros <= amount;
}

type Admission = { ok: true; generationId: string; bound: PulseBound } | { ok: false; reason: PulseOutcome };
export async function reservePulse(
  tx: Tx,
  core: Core,
  lease: OccurrenceLease,
  now: Date,
): Promise<Admission> {
  const interrupted = { ok: false, reason: "interrupted" } as const;
  const { organizationId, userId } = tenantOf(tx);
  if (!userId || !lease.pulseId || lease.userId !== userId || organizationId !== lease.organizationId)
    return interrupted;
  const [e] = await tx.select().from(E).where(eq(E.id, lease.pulseId)).for("update");
  if (!e?.enabled || e.version !== lease.revision || e.agentId !== lease.agentId) return interrupted;
  const [limit] = await tx.select().from(L).where(eq(L.userId, userId)).for("share");
  if (!limit || limit.version !== lease.limitVersion) return interrupted;
  const [bot] = await tx
    .select()
    .from(agents)
    .where(
      and(
        eq(agents.id, e.agentId),
        eq(agents.ownerUserId, userId),
        eq(agents.scope, "personal"),
        isNull(agents.deletedAt),
      ),
    )
    .for("share");
  if (bot?.status !== "ready") return { ok: false, reason: "model_unavailable" };
  const model = { provider: bot.modelProvider, modelId: bot.modelId };
  if (!(await checkAutomationModel(core, tx, { agentId: e.agentId, model })).ok)
    return { ok: false, reason: "model_unavailable" };
  const bound = resolvePulseBound(core.env, model, now);
  if (!bound || pulseMeterHash(bound) !== e.meterHash) return { ok: false, reason: "unknown_cost" };
  const day = utcDay(now);
  await tx.insert(D).values({ organizationId, userId, day }).onConflictDoNothing();
  const [daily] = await tx.select().from(D).where(eq(D.day, day)).for("update");
  if (!daily) return interrupted;
  const [current] = await tx
    .select()
    .from(Q)
    .where(
      and(
        eq(Q.id, lease.id),
        eq(Q.pulseId, e.id),
        eq(Q.eventId, lease.eventId),
        eq(Q.leaseId, lease.leaseId),
        eq(Q.state, "claimed"),
        gt(Q.leaseUntil, now.toISOString()),
      ),
    )
    .for("update");
  if (
    !current ||
    current.revision !== e.version ||
    current.limitVersion !== limit.version ||
    current.agentId !== bot.id
  )
    return interrupted;
  if (!pulseAdmission(e.settings, new Date(current.scheduledAt), now))
    return { ok: false, reason: "outside_hours" };
  const quote = quotePulse(bound, limit.dailyMicros - daily.spentMicros - daily.heldMicros, now);
  if (!quote.ok) return quote;
  const cap = effectiveDailyLimit(bot.scope, readCapabilities(bot), await loadPolicy(tx));
  if (cap < 1 || !(await consumeTurn(tx, bot.id, cap, now)).ok) return { ok: false, reason: "limit" };
  // Failure after counting usage must roll back this entire transaction.
  if (!(await admitOccurrence(tx, lease, now))) throw new Error("Lost Pulse admission");
  await tx.insert(R).values({
    organizationId,
    userId,
    agentId: bot.id,
    generationId: current.eventId,
    occurrenceId: current.id,
    day,
    maximumMicros: quote.maximumMicros,
    limitVersion: limit.version,
    modelRevision: quote.modelRevision,
    priceRevision: quote.priceRevision,
  });
  await tx
    .update(D)
    .set({ heldMicros: daily.heldMicros + quote.maximumMicros })
    .where(eq(D.day, day));
  return { ok: true, generationId: current.eventId, bound };
}

export async function holdUncertain(tx: Tx, generationId: string) {
  const [held] = await tx
    .update(R)
    .set({ state: "uncertain" })
    .where(and(eq(R.generationId, generationId), eq(R.state, "held")))
    .returning({ id: R.generationId });
  return !!held;
}

/** Only a receipt issued for this generation by the original meter may release
 * a hold. A missing response never implies zero usage, including after Stop. */
export async function settlePulse(tx: Tx, generationId: string, usage: PulseUnits, now: Date) {
  const bound = pulseReceipt(generationId, usage);
  if (!bound) return false;
  const chargedMicros = pricedMicros(bound.price, usage);
  if (chargedMicros === null) return false;
  const [reservation] = await tx.select().from(R).where(eq(R.generationId, generationId));
  if (
    !reservation ||
    reservation.priceRevision !== bound.priceRevision ||
    reservation.modelRevision !== bound.modelRevision ||
    chargedMicros > reservation.maximumMicros
  )
    return false;
  const [daily] = await tx.select().from(D).where(eq(D.day, reservation.day)).for("update");
  if (!daily) return false;
  const [settled] = await tx
    .update(R)
    .set({
      state: "settled",
      chargedMicros,
      settledAt: now.toISOString(),
      inputTokens: usage.uncached + usage.cached,
      outputTokens: usage.output + usage.reasoning,
    })
    .where(and(eq(R.generationId, generationId), inArray(R.state, ["held", "uncertain"])))
    .returning({ max: R.maximumMicros });
  if (!settled) return false;
  await tx
    .update(D)
    .set({
      heldMicros: sql`${D.heldMicros}-${settled.max}`,
      spentMicros: sql`${D.spentMicros}+${chargedMicros}`,
    })
    .where(eq(D.day, reservation.day));
  return true;
}
