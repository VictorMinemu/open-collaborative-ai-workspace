import { randomUUID } from "node:crypto";
import { PULSE_DEFAULTS } from "@ocw/contracts";
import { pulseEnrollments, pulseLimits } from "@ocw/db";
import type { useBackground } from "../../testing-background";
import { resolvePulseBound } from "../model-gateway";
import { claimDuePulse, claimOccurrence } from "./occurrences";
import { pulseMeterHash, quotePulse } from "./pulse-quote";
import { advancePulse } from "./pulse-window";

export async function preparePulse(
  f: ReturnType<typeof useBackground>,
  opts: { second?: boolean; daily?: number; agentId?: string; at?: string } = {},
) {
  const { core, s, personal, clock, fake } = f.get();
  clock.set(opts.at ?? "2026-03-23T09:00:00Z");
  const now = clock.now();
  const ctx = { organizationId: s.orgA, userId: s.samId };
  const agentId = opts.agentId ?? (opts.second ? randomUUID() : personal);
  if (opts.second)
    await s.su.query(
      "insert into app.agents(id,organization_id,owner_user_id,scope,name,username,instructions,model_provider,model_id,status) values ($1,$2,$3,'personal','Atlas',$4,'test','mock','mock-1','ready')",
      [agentId, s.orgA, s.samId, `atlas${agentId.slice(0, 6)}`],
    );
  else await s.su.query("update app.agents set status='ready' where id=$1", [agentId]);
  const bound = resolvePulseBound(core.env, { provider: "mock", modelId: "mock-1" }, now);
  const quote = quotePulse(bound, 1_000_000, now);
  if (!quote.ok || !fake) throw new Error("Missing bounded test fixture");
  const { dailyMicros, ...defaults } = PULSE_DEFAULTS;
  const lease = await core.db.withTenant(ctx, async (tx) => {
    await tx
      .insert(pulseLimits)
      .values({ ...ctx, dailyMicros: opts.daily ?? quote.maximumMicros })
      .onConflictDoNothing();
    const [e] = await tx
      .insert(pulseEnrollments)
      .values({
        ...ctx,
        agentId,
        settings: { ...defaults, timeZone: "UTC" },
        enabled: true,
        meterHash: pulseMeterHash(quote),
        nextDueAt: now.toISOString(),
      })
      .returning();
    if (!e) throw new Error("No enrollment");
    const row = await claimDuePulse(tx, core, e.id, now, advancePulse);
    return row ? claimOccurrence(tx, row.id, now) : null;
  });
  if (!lease) throw new Error("Missing occurrence");
  const count = async () =>
    ((await (await fetch(`${fake.baseUrl}/__fake/background`)).json()) as { generations: number })
      .generations;
  return { lease, core, s, ctx, agentId, now, clock, quote, count };
}
