import type { PulseOutcome } from "@ocw/contracts";
import { pulseEnrollments as E, pulseReservations as R, type Tx } from "@ocw/db";
import { and, eq, inArray } from "drizzle-orm";
import type { Core } from "../../core";
import { resolvePulseBound } from "../model-gateway";
import { completeOccurrence, type OccurrenceLease } from "./occurrences";
import { holdUncertain, type reservePulse, settlePulse } from "./pulse-ledger";
import { pulseMeterHash } from "./pulse-quote";

type Owner = { organizationId: string; userId: string };

/** Read the original meter only. A missing receipt is never enough to replay a generation. */
export async function reconcilePulseCharge(core: Core, owner: Owner, generationId: string, now: Date) {
  const hold = await core.db.withTenant(owner, async (tx) => {
    const [row] = await tx
      .select()
      .from(R)
      .where(and(eq(R.generationId, generationId), inArray(R.state, ["held", "uncertain"])));
    if (row) await holdUncertain(tx, generationId);
    return row;
  });
  if (!hold) return false;
  // The only meter we currently support is the test-only one, independent of the bot's current model.
  const meter = resolvePulseBound(core.env, { provider: "mock", modelId: "mock-1" }, now);
  if (!meter || pulseMeterHash(meter) !== pulseMeterHash(hold)) return false;
  const usage = await meter.receipt(generationId).catch(() => null);
  return !!usage && core.db.withTenant(owner, (tx) => settlePulse(tx, generationId, usage, now));
}

export async function finalizePulse(
  tx: Tx,
  lease: OccurrenceLease,
  result: PulseOutcome,
  now: Date,
  child?: string,
) {
  if (!lease.pulseId) return false;
  // Disable or edit may have happened after dispatch. The old hold is still payable,
  // but never changes a new enrollment's state or initiates additional work.
  const [enrollment] = await tx.select().from(E).where(eq(E.id, lease.pulseId)).for("update");
  if (!(await completeOccurrence(tx, lease, result, now, child))) return false;
  if (enrollment?.enabled && enrollment.version === lease.revision)
    await tx
      .update(E)
      .set({ lastResult: result, lastCheckedAt: now.toISOString() })
      .where(eq(E.id, lease.pulseId));
  return true;
}

type Admission = Extract<Awaited<ReturnType<typeof reservePulse>>, { ok: true }>;
/** Only server-derived opaque ids and a closed question reach this bounded assessment.
 * No source content, child, continuation, tool loop or retry is available. */
export async function runBoundedCheck(
  core: Core,
  owner: Owner,
  lease: OccurrenceLease,
  admission: Admission,
  child: string,
  now: Date,
) {
  const { bound, generationId } = admission;
  const result = await bound
    .invoke(generationId, JSON.stringify({ check: child, decision: "review" }), now)
    .catch(() => null);
  const settled = result
    ? await core.db.withTenant(owner, (tx) => settlePulse(tx, generationId, result, now))
    : await reconcilePulseCharge(core, owner, generationId, now);
  await core.db.withTenant(owner, async (tx) => {
    if (!settled) await holdUncertain(tx, generationId);
    await finalizePulse(tx, lease, settled ? "needs_review" : "held", now, child);
  });
}
