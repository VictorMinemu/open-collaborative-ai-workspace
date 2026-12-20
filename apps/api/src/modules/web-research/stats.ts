import type { WebProviderId, WebProviderOutcome } from "@ocw/contracts";
import { type Tx, tenantOf, webProviderStats } from "@ocw/db";
import { and, eq, gte, sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { ProviderTotals } from "./order";

type Delta = Pick<
  ProviderTotals,
  "calls" | "answered" | "blocked" | "errors" | "timeouts" | "empty" | "readHits" | "citedHits"
>;
const counters: Delta = {
  calls: 0,
  answered: 0,
  blocked: 0,
  errors: 0,
  timeouts: 0,
  empty: 0,
  readHits: 0,
  citedHits: 0,
};

async function increment(tx: Tx, provider: WebProviderId, engine: string, patch: Partial<Delta>) {
  const table = webProviderStats;
  const values = { ...counters, ...patch };
  await tx
    .insert(table)
    .values({
      organizationId: tenantOf(tx).organizationId,
      provider,
      engine,
      day: sql`current_date`,
      ...values,
    })
    .onConflictDoUpdate({
      target: [table.organizationId, table.day, table.provider, table.engine],
      set: {
        calls: sql`${table.calls}+excluded.calls`,
        answered: sql`${table.answered}+excluded.answered`,
        blocked: sql`${table.blocked}+excluded.blocked`,
        errors: sql`${table.errors}+excluded.errors`,
        timeouts: sql`${table.timeouts}+excluded.timeouts`,
        empty: sql`${table.empty}+excluded.empty`,
        readHits: sql`${table.readHits}+excluded.read_hits`,
        citedHits: sql`${table.citedHits}+excluded.cited_hits`,
      },
    });
}

export async function recordProviderOutcome(
  core: Pick<Core, "db">,
  orgId: string,
  provider: WebProviderId,
  outcome: WebProviderOutcome,
  engine = "",
) {
  if (outcome === "off" || outcome === "resting" || outcome === "over_limit") return;
  if (engine && !/^[\w.+ -]{1,100}$/u.test(engine)) return;
  const field = outcome === "error" ? "errors" : outcome === "timeout" ? "timeouts" : outcome;
  await core.db.withTenant({ organizationId: orgId }, (t) =>
    increment(t, provider, engine, { calls: 1, [field]: 1 }),
  );
}
export async function recordSourceHit(
  tx: Tx,
  provider: WebProviderId | "direct",
  kind: "read" | "cited",
  count = 1,
) {
  if (provider !== "direct")
    await increment(tx, provider, "", kind === "read" ? { readHits: count } : { citedHits: count });
}

export async function providerHealth(tx: Tx): Promise<ProviderTotals[]> {
  const s = webProviderStats;
  const sum = (
    field:
      | typeof s.calls
      | typeof s.answered
      | typeof s.empty
      | typeof s.blocked
      | typeof s.errors
      | typeof s.timeouts
      | typeof s.readHits
      | typeof s.citedHits,
  ) => sql<number>`sum(${field})::int`;
  const rows = await tx
    .select({
      provider: s.provider,
      engine: s.engine,
      calls: sum(s.calls),
      answered: sum(s.answered),
      empty: sum(s.empty),
      blocked: sum(s.blocked),
      errors: sum(s.errors),
      timeouts: sum(s.timeouts),
      readHits: sum(s.readHits),
      citedHits: sum(s.citedHits),
    })
    .from(s)
    .where(and(eq(s.organizationId, tenantOf(tx).organizationId), gte(s.day, sql`current_date - 6`)))
    .groupBy(s.provider, s.engine)
    .orderBy(s.provider, s.engine);
  return rows.flatMap((r) => (r.provider === "direct" ? [] : [{ ...r, provider: r.provider }]));
}
