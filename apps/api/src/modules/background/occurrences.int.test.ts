import { randomUUID } from "node:crypto";
import { PULSE_DEFAULTS } from "@ocw/contracts";
import { backgroundOccurrences, pulseEnrollments, pulseLimits, type Tx } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import {
  admitOccurrence,
  claimDuePulse,
  claimOccurrence,
  completeOccurrence,
  dueBackground,
  reconcileOccurrence,
  resolveActor,
} from "./occurrences";

const f = useBackground();
it("rolls back enqueue, races due workers, replaces a lost lease but fences every admitted effect", async () => {
  const { s, core, clock, personal } = f.get();
  const ctx = { organizationId: s.orgA, userId: s.samId };
  const now = clock.now();
  const { dailyMicros, ...settings } = PULSE_DEFAULTS;
  const [pulse] = await core.db.withTenant(ctx, async (tx) => {
    await tx.insert(pulseLimits).values({ ...ctx, dailyMicros });
    return tx
      .insert(pulseEnrollments)
      .values({
        ...ctx,
        agentId: personal,
        settings: { ...settings, timeZone: "UTC" },
        enabled: true,
        nextDueAt: now.toISOString(),
      })
      .returning();
  });
  if (!pulse) throw new Error("No pulse");
  const due = await dueBackground(core, now);
  expect(due).toContainEqual({ organizationId: s.orgA, kind: "pulse", id: pulse.id });
  expect(await resolveActor(core, s.orgB, "pulse", pulse.id)).toBeNull();
  expect(await resolveActor(core, s.orgA, "pulse", pulse.id)).toEqual({ ...ctx, agentId: personal });
  const select = (tx: Tx) =>
    claimDuePulse(tx, core, pulse.id, now, () => ({
      slot: "2026-03-23T08:00",
      next: new Date(now.getTime() + 3600000),
    }));
  const count = async () =>
    Number(
      (
        await s.su.query(
          "select count(*) as n from pgboss.job where name='background.review' and data->>'organizationId'=$1",
          [s.orgA],
        )
      ).rows[0].n,
    );
  await expect(
    core.db.withTenant(ctx, async (tx) => {
      await select(tx);
      throw new Error("rollback");
    }),
  ).rejects.toThrow("rollback");
  expect(await count()).toEqual(0);
  const both = await Promise.all([core.db.withTenant(ctx, select), core.db.withTenant(ctx, select)]);
  expect(both.filter(Boolean)).toHaveLength(1);
  expect(await count()).toBe(1);
  const id = both.find(Boolean)?.id;
  if (!id) throw new Error("missing occurrence");
  const claim = () => core.db.withTenant(ctx, (tx) => claimOccurrence(tx, id, clock.now()));
  const first = await claim();
  if (!first) throw new Error("missing lease");
  expect(await claim()).toBeNull();
  clock.advance(61000);
  const second = await claim();
  if (!second) throw new Error("missing second lease");
  expect(second.leaseId).not.toEqual(first.leaseId);
  expect(second.eventId).toEqual(first.eventId);
  expect(await core.db.withTenant(ctx, (tx) => admitOccurrence(tx, first, clock.now()))).toBe(false);
  expect(await core.db.withTenant(ctx, (tx) => admitOccurrence(tx, second, clock.now()))).toBe(true);
  clock.advance(21 * 60000);
  expect(await claim()).toBeNull();
  await core.db.withTenant(ctx, (tx) => reconcileOccurrence(tx, core, id, clock.now()));
  const [row] = await core.db.withTenant(ctx, (tx) =>
    tx.select().from(backgroundOccurrences).where(eq(backgroundOccurrences.id, id)),
  );
  expect(row).toMatchObject({ state: "uncertain", eventId: second.eventId, outcome: "interrupted" });
  expect(await core.db.withTenant(ctx, (tx) => completeOccurrence(tx, second, "checked", clock.now()))).toBe(
    false,
  );
  const [query] = await core.db.withTenant(
    ctx,
    async (tx) =>
      (
        await tx.execute(
          sql`select data from pgboss.job where name='background.review' and data->>'occurrenceId'=${id}`,
        )
      ).rows,
  );
  expect(query?.data).toEqual({ organizationId: s.orgA, occurrenceId: id });
  expect(await resolveActor(core, s.orgA, "occurrence", randomUUID())).toBeNull();
});

it("advances another tenant independently and commits a deterministic outcome exactly once", async () => {
  const { s, core, clock } = f.get();
  const ctx = { organizationId: s.orgB, userId: s.eveId };
  const now = clock.now();
  const agentId = randomUUID();
  await s.su.query(
    "insert into app.agents(id,organization_id,owner_user_id,scope,name,username,instructions,model_provider,model_id,status) values ($1,$2,$3,'personal','Mate','mate','test','mock','mock-1','ready')",
    [agentId, s.orgB, s.eveId],
  );
  const { dailyMicros, ...settings } = PULSE_DEFAULTS;
  const result = await core.db.withTenant(ctx, async (tx) => {
    await tx.insert(pulseLimits).values({ ...ctx, dailyMicros });
    const [e] = await tx
      .insert(pulseEnrollments)
      .values({
        ...ctx,
        agentId,
        settings: { ...settings, timeZone: "UTC" },
        enabled: true,
        nextDueAt: now.toISOString(),
      })
      .returning();
    if (!e) throw new Error("Missing pulse");
    return claimDuePulse(tx, core, e.id, now, () => ({
      slot: "2026-03-23T08:00",
      next: new Date(now.getTime() + 3600000),
    }));
  });
  if (!result) throw new Error("Missing occurrence");
  expect(await resolveActor(core, s.orgA, "occurrence", result.id)).toBeNull();
  await core.db.withTenant(ctx, async (tx) => {
    const lease = await claimOccurrence(tx, result.id, now);
    if (!lease) throw new Error("Missing lease");
    expect(await completeOccurrence(tx, lease, "no_change", now)).toBe(true);
    expect(await completeOccurrence(tx, lease, "checked", now)).toBe(false);
  });
});
