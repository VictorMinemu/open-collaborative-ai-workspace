import {
  COST_FACTOR_WINDOW_DAYS,
  costFactorFrom,
  type DeclaredPrices,
  roundFactor,
  USAGE_FACTOR_MIN_ROWS,
} from "@ocw/contracts";
import { agentTurns, aiUsageRecords as records, type Tx, tenantOf } from "@ocw/db";
import { and, eq, gte, inArray, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";

const Medians = z.strictObject({
  medians: z.record(z.string(), z.number().nonnegative()),
  counts: z.record(z.string(), z.int().nonnegative()),
});
type Medians = z.infer<typeof Medians>;
const recent = () => gte(records.createdAt, sql`now()-make_interval(days=>${COST_FACTOR_WINDOW_DAYS})`);
const reference = sql<string>`${records.provider} || '/' || ${records.modelId}`;

/** Tenant-scoped medians. Never put individual records, chat ids or requester ids in the cache. */
export async function orgCostMedians(core: Core, tx: Tx): Promise<Medians> {
  const key = `ocw:cost-factor:${tenantOf(tx).organizationId}`;
  const redis = core.bus.pub;
  try {
    const raw = await redis.get(key);
    if (raw) return Medians.parse(JSON.parse(raw));
  } catch {
    /* Invalid data or an unavailable cache is a miss. */
  }
  const rows = await tx
    .select({
      ref: reference,
      median: sql<number>`percentile_cont(0.5) within group (order by ${records.costMicrosUsd})`.mapWith(
        Number,
      ),
      count: sql<number>`count(*)`.mapWith(Number),
    })
    .from(records)
    .where(and(inArray(records.kind, ["chat", "agent_turn"]), isNotNull(records.costMicrosUsd), recent()))
    .groupBy(records.provider, records.modelId);
  const result: Medians = { medians: {}, counts: {} };
  for (const { ref, median, count } of rows) {
    result.medians[ref] = median;
    result.counts[ref] = count;
  }
  await redis.set(key, JSON.stringify(result), { expiration: { type: "EX", value: 600 } }).catch(() => {});
  return result;
}
export function catalogFactors(data: Medians, defaultRef: string, ref: string, prices: DeclaredPrices = {}) {
  return costFactorFrom({ ...data, defaultRef, ref, prices });
}
/** This chat's Automatic mix, computed in the viewer's transaction. Fixed overrides do not enter its average. */
export async function autoChatFactor(
  tx: Tx,
  conversationId: string,
  defaultRef: string,
  data: Medians,
  prices: DeclaredPrices,
) {
  const rows = await tx
    .select({ ref: reference, n: sql<number>`count(*)`.mapWith(Number) })
    .from(records)
    .innerJoin(agentTurns, eq(agentTurns.eventId, records.subjectId))
    .where(
      and(
        eq(records.kind, "agent_turn"),
        eq(records.conversationId, conversationId),
        eq(agentTurns.modelChoice, "auto"),
        isNotNull(records.costMicrosUsd),
        recent(),
      ),
    )
    .groupBy(records.provider, records.modelId);
  let sum = 0,
    count = 0;
  for (const row of rows) {
    const factor = catalogFactors(data, defaultRef, row.ref, prices);
    if (!factor) continue;
    sum += factor.value * row.n;
    count += row.n;
  }
  return count >= USAGE_FACTOR_MIN_ROWS ? { value: roundFactor(sum / count), basis: "usage" as const } : null;
}
