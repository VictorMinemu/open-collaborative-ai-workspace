import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { growthAllowed } from "./modules/memory-growth";
import { type GrowthWorld, startGrowthWorld } from "./testing-memory-growth";
import { ok } from "./testing-skills";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
it("mounts the owner route on the real services with no consent or external calls", async () => {
  const { core } = s.stack.built;
  const bots = (
    await s.su.query(
      "select id, owner_user_id from app.agents where scope='personal' and organization_id=$1",
      [s.orgA],
    )
  ).rows;
  expect(bots.length).toBe(2);
  for (const { id, owner_user_id } of bots) {
    const actor = owner_user_id === s.anaId ? s.ana : s.mia;
    const response = await ok(actor.request("GET", `/api/v1/me/agents/${id}/memory-review`));
    expect(response).toMatchObject({ agentId: id, enabled: false });
  }
  expect(core.growthGuard).toBeDefined();
  expect((await s.su.query("select * from app.memory_growth_settings")).rowCount).toBe(0);
  expect((await s.su.query("select * from pgboss.job where name like 'memory_growth.%'")).rowCount).toBe(0);
  expect(s.requests()).toHaveLength(0);
});
it("denies review-origin projections and decisions without a bound verifier", async () => {
  const { core } = s.stack.built;
  await core.db.withTenant({ organizationId: s.orgA, userId: s.anaId }, async (tx) => {
    for (const lock of [false, true]) {
      expect(await growthAllowed(undefined, tx, null, lock)).toBe(true);
      const ref = { suggestionId: randomUUID(), ownerUserId: s.anaId, action: "style" as const };
      expect(await growthAllowed(undefined, tx, ref, lock)).toBe(false);
      expect(await growthAllowed(core.growthGuard, tx, ref, lock)).toBe(false);
    }
  });
});
