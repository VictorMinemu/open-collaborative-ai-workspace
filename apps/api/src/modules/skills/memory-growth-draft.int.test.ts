import { afterAll, beforeAll, expect, it } from "vitest";
import { briefing, observePattern } from "../../testing-growth-pattern";
import { growthContext } from "../../testing-growth-review";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
  await growthContext(s).enroll({ memory: false, patterns: true });
});
afterAll(async () => {
  await s?.stop();
});
it("requires a private destination, a clean draft and three distinct occurrences, then posts just once", async () => {
  const first = await observePattern(s, briefing(), 2);
  expect(await first.stage()).toBeNull();
  const third = await observePattern(s, briefing(), 1);
  expect(await third.stage(s.conv.ventas)).toBeNull();
  const attempts = await Promise.all([third.stage(), third.stage()]);
  expect(attempts.filter(Boolean)).toHaveLength(1);
  expect(attempts.find(Boolean)).toMatchObject({ action: "skill" });
  const drafts = await s.su.query(
    `select d.event_id, d.conversation_id,d.owner_user_id,d.agent_id,d.state,d.growth_suggestion_id, a.kind,a.status,a.event_id as approval_event,g.observations
 from app.skill_drafts d join app.approval_requests a on a.id=d.approval_request_id join app.memory_growth_suggestions g on g.id=d.growth_suggestion_id and g.approval_request_id=a.id where d.owner_user_id=$1`,
    [s.anaId],
  );
  expect(drafts.rows).toEqual([
    {
      event_id: null,
      conversation_id: s.conv.dm,
      owner_user_id: s.anaId,
      agent_id: s.nova,
      state: "pending",
      growth_suggestion_id: attempts.find(Boolean)!.suggestionId,
      kind: "skill.save",
      status: "pending",
      approval_event: null,
      observations: 3,
    },
  ]);
  const flagged = await observePattern(s, briefing("unsafe-draft", "!`date`"));
  expect(await flagged.stage()).toBeNull();
  expect((await s.su.query("select id from app.skills where name='weekly-briefing'")).rows).toHaveLength(0);
  await s.su.query(
    `insert into app.skill_drafts(organization_id,owner_user_id,agent_id,conversation_id,payload,draft_sha256,expires_at)
    select d.organization_id,d.owner_user_id,d.agent_id,d.conversation_id,d.payload,d.draft_sha256,d.expires_at
    from app.skill_drafts d cross join generate_series(1,9) where d.owner_user_id=$1`,
    [s.anaId],
  );
  const capped = await observePattern(s, briefing("over-quota"));
  expect(await capped.stage()).toBeNull();
  expect(
    (await s.su.query("select id from app.skill_drafts where owner_user_id=$1", [s.anaId])).rows,
  ).toHaveLength(10);
});
