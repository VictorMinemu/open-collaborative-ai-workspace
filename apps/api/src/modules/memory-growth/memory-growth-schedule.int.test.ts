import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { claimGrowthWindows } from "./schedule";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
it("claims and enqueues one most recent window per active owner across tenants even when two workers race", async () => {
  const core = s.stack.built.core;
  const now = new Date("2026-12-14T02:00:00Z");
  const leoBot = randomUUID();
  await s.su.query(
    `insert into app.agents(id,organization_id,name,username,instructions,model_provider,model_id,status,scope,owner_user_id)
   values($1,$2,'Peer','peer','Help','mock','mock-1','ready','personal',$3)`,
    [leoBot, s.orgB, s.leoId],
  );
  expect(await claimGrowthWindows(core, now)).toBe(0);
  const setup = async (org: string, user: string, bot: string) =>
    s.su.query(
      `insert into app.memory_growth_settings(organization_id,owner_user_id,agent_id,enabled,memory,model,enrolled_at,next_run)
  values($1,$2,$3,true,true,'{"backend":"mock","provider":"mock","modelId":"mock-1"}','2026-12-10 13:30:00Z','2026-12-11 02:00:00Z')`,
      [org, user, bot],
    );
  await setup(s.orgA, s.anaId, s.nova);
  await setup(s.orgB, s.leoId, leoBot);
  const two = await Promise.all([claimGrowthWindows(core, now), claimGrowthWindows(core, now)]);
  expect(two[0] + two[1]).toBe(2);
  const { rows } =
    await s.su.query(`select g.id,g.owner_user_id,g.organization_id,g.agent_id,g.skipped_windows,g.window_start,g.window_end,j.data
    from app.memory_growth_runs g join pgboss.job j on j.name='memory_growth.run' and j.data->>'runId'=g.id::text`);
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    expect(row.skipped_windows).toBe(3);
    expect(new Date(row.window_start)).toEqual(new Date("2026-12-13T02:00:00Z"));
    expect(new Date(row.window_end)).toEqual(now);
    expect(row.data).toEqual({
      runId: row.id,
      agentId: row.agent_id,
      ownerUserId: row.owner_user_id,
      organizationId: row.organization_id,
    });
  }
  expect(await claimGrowthWindows(core, now)).toBe(0);
  await s.su.query("update app.memory_growth_settings set enabled=false,revision=2 where owner_user_id=$1", [
    s.anaId,
  ]);
  await s.su.query("update app.org_members set deactivated_at=now() where user_id=$1", [s.leoId]);
  expect(await claimGrowthWindows(core, new Date("2026-12-15T02:00:00Z"))).toBe(0);
  expect((await s.su.query("select count(*)::int n from app.memory_growth_runs")).rows[0].n).toBe(2);
  expect(s.requests()).toHaveLength(0);
});
