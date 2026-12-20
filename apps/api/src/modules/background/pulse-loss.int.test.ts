import { pulseEnrollments } from "@ocw/db";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { reconcilePulseCharge } from "./pulse-admission";
import { pulseBalance, reservePulse } from "./pulse-ledger";
import { preparePulse } from "./testing-pulse";

const f = useBackground({ bounded: true });
it("never repeats a lost call, reclaims only a proven receipt and denies stale meter revisions", async () => {
  const { core, s, lease, ctx, now, count } = await preparePulse(f);
  const reserve = () => core.db.withTenant(ctx, (tx) => reservePulse(tx, core, lease, now));
  const [e] = await core.db.withTenant(ctx, (tx) => tx.select().from(pulseEnrollments));
  if (!e) throw Error("Missing fixture");
  await core.db.withTenant(ctx, (tx) => tx.update(pulseEnrollments).set({ meterHash: null }));
  expect(await reserve()).toMatchObject({ ok: false, reason: "unknown_cost" });
  await core.db.withTenant(ctx, (tx) => tx.update(pulseEnrollments).set({ meterHash: e.meterHash }));
  const r = await reserve();
  if (!r.ok) throw Error("No admission");
  expect(await reconcilePulseCharge(core, { ...ctx, userId: s.alexId }, lease.eventId, now)).toBe(false);
  expect(await reconcilePulseCharge(core, ctx, lease.eventId, now)).toBe(false);
  expect(await core.db.withTenant(ctx, (tx) => pulseBalance(tx, now))).toMatchObject({ uncertain: true });
  expect(await count()).toBe(0);
  await r.bound.invoke(r.generationId, "synthetic", now);
  expect(await reconcilePulseCharge(core, ctx, lease.eventId, now)).toBe(true);
  expect(await reconcilePulseCharge(core, ctx, lease.eventId, now)).toBe(false);
  expect(await count()).toBe(1);
});
