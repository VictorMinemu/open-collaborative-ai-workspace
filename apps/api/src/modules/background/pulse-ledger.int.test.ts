import { agentUsageDaily, pulseDays, pulseLimits, pulseReservations } from "@ocw/db";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { canSetPulseLimit, pulseBalance, reservePulse } from "./pulse-ledger";
import { preparePulse } from "./testing-pulse";

const f = useBackground({ bounded: true });
it("serializes the final shared balance across two agents and requires both live revisions", async () => {
  const a = await preparePulse(f),
    b = await preparePulse(f, { second: true });
  const { core, s, ctx, now, quote, count } = a;
  const attempt = (p: typeof a) => core.db.withTenant(ctx, (tx) => reservePulse(tx, core, p.lease, now));
  const results = await Promise.all([attempt(a), attempt(b)]);
  expect(results.filter((r) => r.ok)).toHaveLength(1);
  expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, reason: "limit" }]);
  const winner = results.find((r) => r.ok);
  if (!winner?.ok) throw new Error("No admission");
  expect(winner.bound.priceRevision).toBe(quote.priceRevision);
  expect(await attempt(winner.generationId === a.lease.eventId ? a : b)).toEqual({
    ok: false,
    reason: "interrupted",
  });
  await core.db.withTenant(ctx, async (tx) => {
    expect(await pulseBalance(tx, now)).toMatchObject({
      reservedMicros: quote.maximumMicros,
      spentMicros: 0,
      uncertain: false,
    });
    expect(await canSetPulseLimit(tx, now, quote.maximumMicros - 1)).toBe(false);
    expect(await canSetPulseLimit(tx, now, quote.maximumMicros)).toBe(true);
    expect(await tx.select().from(agentUsageDaily)).toHaveLength(1);
    await tx.update(pulseLimits).set({ version: 2, dailyMicros: 1_000_000 });
  });
  expect(await attempt(winner.generationId === a.lease.eventId ? b : a)).toEqual({
    ok: false,
    reason: "interrupted",
  });
  for (const other of [
    { ...ctx, userId: s.alexId },
    { ...ctx, userId: s.victorId },
    { organizationId: s.orgB, userId: s.eveId },
  ]) {
    await core.db.withTenant(other, async (tx) => {
      expect(await tx.select().from(pulseDays)).toEqual([]);
      expect(await tx.select().from(pulseReservations)).toEqual([]);
      expect((await reservePulse(tx, core, a.lease, now)).ok).toBe(false);
    });
  }
  expect(await count()).toEqual(0);
});
