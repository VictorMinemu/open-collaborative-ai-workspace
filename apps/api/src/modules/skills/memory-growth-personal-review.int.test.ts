import { GrowthImprovement, GrowthImprovements } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { growthSkill } from "../../testing-growth-evaluation";
import { growthWorker } from "../../testing-growth-worker";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});

it("lists and shows the exact change to the owner alone and refuses a held card when examples change", async () => {
  const { enroll, queue, drain } = growthWorker(s);
  await enroll({ skills: true, memory: false });
  const { skill, update, example } = await growthSkill(s, "write-overview");
  await queue();
  await drain();
  const base = `/api/v1/skills/${skill.skillId}/improvements`;
  const list = async () => GrowthImprovements.parse(await ok(s.ana.request("GET", base)));
  const { items } = await list();
  expect(items).toMatchObject([{ state: "pending", trigger: "nightly" }]);
  const route = `${base}/${items[0]!.id}`;
  for (const client of [s.sam, s.mia, s.leo]) {
    expect((await client.request("GET", base)).status).toBe(404);
    expect((await client.request("GET", route)).status).toBe(404);
  }
  const change = GrowthImprovement.parse(await ok(s.ana.request("GET", route)));
  expect(change).toMatchObject({
    skillId: skill.skillId,
    baseVersionId: skill.versionId,
    shared: false,
    base: expect.stringContaining("Start with pending."),
    candidate: expect.stringContaining("Lead with Done."),
    diff: expect.stringContaining("-Start with pending."),
    evaluation: {
      status: "complete",
      revision: 1,
      cases: [{ id: example.id, baseline: false, candidate: true }],
    },
    conversationId: s.conv.dm,
  });
  expect(JSON.stringify(change)).not.toMatch(
    /Draft a short update|private check|Please give|Pending\.\s*Done/iu,
  );
  expect(change.messageId).toBeTruthy();
  const cardPath = `/api/v1/cards/${change.messageId}`;
  const { approval } = await ok(s.ana.request("GET", cardPath));
  expect(
    (await s.ana.request("POST", `${route}/decision`, { action: "request_review", digest: change.digest }))
      .status,
  ).toBeGreaterThanOrEqual(400);
  await update(1);
  expect((await s.ana.request("GET", route)).status).toBe(404);
  expect((await list()).items[0]).toMatchObject({ state: "stale" });
  expect(
    (
      await s.ana.request("POST", `${cardPath}/decision`, {
        outcome: "approved",
        actionHash: approval.actionHash,
      })
    ).status,
  ).toBeGreaterThanOrEqual(400);
  expect(
    (await s.su.query("select stable_version_id from app.skills where id=$1", [skill.skillId])).rows[0]
      .stable_version_id,
  ).toBe(skill.versionId);
});
