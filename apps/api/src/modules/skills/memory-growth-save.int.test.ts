import { afterAll, beforeAll, expect, it } from "vitest";
import { skillProposal } from "../../testing-growth-pattern";
import { growthContext } from "../../testing-growth-review";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
  await growthContext(s).enroll({ memory: false, patterns: true });
});
afterAll(async () => {
  await s?.stop();
});
it("saves at most once, only for the owner, including Edit first and Discard", async () => {
  const d = await skillProposal(s, "daily-summary");
  expect(await ok(d.view())).toMatchObject({ state: "pending", draftId: d.draftId });
  for (const who of [s.sam, s.mia, s.leo]) {
    expect((await d.view(who)).status).toBe(404);
    expect((await d.edit(who)).status).toBeGreaterThanOrEqual(400);
    expect((await d.decide("approved", who)).status).toBeGreaterThanOrEqual(400);
  }
  const result = await Promise.all([d.decide(), d.decide()]);
  expect(result.filter((r) => r.status === 200)).toHaveLength(1);
  expect(await d.state()).toBe("applied");
  expect((await d.edit()).status).toBeGreaterThanOrEqual(400);
  const second = await skillProposal(s, "monthly-overview");
  expect((await second.edit()).status).toBe(201);
  expect((await second.decide()).status).toBeGreaterThanOrEqual(400);
  expect(await second.state()).toBe("applied");
  const discard = await skillProposal(s, "other-overview");
  await ok(discard.decide("denied"));
  expect(await discard.state()).toBe("declined");
  expect((await discard.edit()).status).toBeGreaterThanOrEqual(400);
  const saved = await s.su.query(
    `select s.name,v.origin,v.author_agent_id as author,f.text from app.skills s join app.skill_versions v on v.id=s.stable_version_id join app.skill_files f on f.version_id=v.id and f.path='SKILL.md' where s.name in ('other-overview','daily-summary','monthly-overview') order by s.name`,
  );
  expect(saved.rows).toEqual([
    {
      name: "daily-summary",
      origin: "agent",
      author: s.nova,
      text: expect.stringContaining("Start with the result."),
    },
    {
      name: "monthly-overview",
      origin: "editor",
      author: s.nova,
      text: expect.stringContaining("Edited by the owner."),
    },
  ]);
});
it("losing a source denies detail, card approval and a held edit", async () => {
  const d = await skillProposal(s, "morning-brief");
  await ok(s.ana.request("DELETE", `/api/v1/messages/${d.messageIds[0]}`));
  expect((await d.view()).status).toBe(404);
  expect((await d.edit()).status).toBeGreaterThanOrEqual(400);
  expect((await d.decide()).status).toBeGreaterThanOrEqual(400);
  const card = await ok(s.ana.request("GET", `/api/v1/cards/${d.messageId}`));
  expect(JSON.stringify(card)).not.toMatch(/Start with the result|Weekly briefing|morning-brief/iu);
  expect((await s.su.query("select id from app.skills where name='morning-brief'")).rows).toHaveLength(0);
});
