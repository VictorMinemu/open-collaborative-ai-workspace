import { pulseEnrollments, pulseReservations } from "@ocw/db";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { resolvePulseBound } from "../model-gateway";
import { holdUncertain, pulseBalance, reservePulse, settlePulse } from "./pulse-ledger";
import { preparePulse } from "./testing-pulse";

const f = useBackground({ bounded: true });
it("keeps ambiguous debt on the original day until a proven generation settles once after Stop", async () => {
  const { ctx, s, core, lease, quote, now, clock, count } = await preparePulse(f);
  const admission = await core.db.withTenant(ctx, (tx) => reservePulse(tx, core, lease, now));
  if (!admission.ok) throw new Error(admission.reason);
  const { generationId, bound } = admission;
  await bound.invoke(generationId, "test", now);
  await core.db.withTenant(ctx, async (tx) => {
    await tx.update(pulseEnrollments).set({ enabled: false, version: 2, nextDueAt: null });
    expect(await holdUncertain(tx, generationId)).toBe(true);
    expect(await pulseBalance(tx, now)).toMatchObject({
      uncertain: true,
      reservedMicros: quote.maximumMicros,
      spentMicros: 0,
    });
  });
  clock.advance(86400000);
  const after = clock.now();
  const retry = resolvePulseBound(core.env, { provider: "mock", modelId: "mock-1" }, after);
  if (!retry) throw new Error("Missing meter");
  const result = await retry.receipt(generationId);
  if (!result) throw new Error("No proof");
  expect(
    await core.db.withTenant({ ...ctx, userId: s.alexId }, (tx) =>
      settlePulse(tx, generationId, result, after),
    ),
  ).toBe(false);
  const settle = () => core.db.withTenant(ctx, (tx) => settlePulse(tx, generationId, result, after));
  expect((await Promise.all([settle(), settle()])).sort()).toEqual([false, true]);
  await core.db.withTenant(ctx, async (tx) => {
    expect(await pulseBalance(tx, now)).toMatchObject({
      uncertain: false,
      reservedMicros: 0,
      spentMicros: 3,
    });
    expect(await pulseBalance(tx, after)).toMatchObject({ reservedMicros: 0, spentMicros: 0 });
    expect(await tx.select().from(pulseReservations)).toMatchObject([
      { day: "2026-03-23", state: "settled", chargedMicros: 3, priceRevision: quote.priceRevision },
    ]);
  });
  expect(await count()).toBe(1);
});
