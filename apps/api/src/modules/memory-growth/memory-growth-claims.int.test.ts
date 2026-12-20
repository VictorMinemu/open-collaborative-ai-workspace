import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { growthContext, salesChannel } from "../../testing-growth-review";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { type GrowthRecipe, reserveGrowthCalls } from "./claims";
import { growthDigest } from "./evidence";
import { reviewRecipe } from "./review-request";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
const example = { id: randomUUID(), prompt: "Summarize" };
const pair: GrowthRecipe<null> = {
  kind: "evaluation",
  prepare: async () => ({
    data: null,
    digest: growthDigest([example]),
    inputs: (["baseline", "candidate"] as const).map((stage) => ({
      purpose: "skill_evaluation",
      stage,
      skill: [{ path: "SKILL.md", text: stage === "baseline" ? "Summarize." : "Include next step." }],
      examples: [example],
    })),
  }),
};
it("serializes owner reservations and charges each daily purpose once, including an indivisible pair", async () => {
  const { enroll, asOwner, deps, night } = growthContext(s);
  await salesChannel(s);
  await enroll({ skills: true, completions: true, sharedScopeId: s.ids.teamScope, style: true });
  const empty = await night();
  const before = new Date("2026-12-14T23:59:59Z");
  const after = new Date("2026-12-15T00:00:00Z");
  const privatePass = reviewRecipe("private");
  expect(await asOwner((tx) => reserveGrowthCalls(tx, deps, empty, privatePass, before))).toMatchObject({
    ok: false,
    reason: "no_sources",
  });
  await s.post("Ship a project update");
  const run = await night();
  const reserve = <T>(recipe: GrowthRecipe<T>, now = before) =>
    asOwner((tx) => reserveGrowthCalls(tx, deps, run, recipe, now));
  const claimed = await Promise.all([reserve(privatePass), reserve(privatePass)]);
  const same = claimed.flatMap((c) => (c.ok ? c.steps.map((x) => x.id) : []));
  expect(new Set(same).size).toBe(1);
  expect((await reserve(reviewRecipe("style"))).ok).toBe(true);
  expect((await reserve(reviewRecipe("shared"))).ok).toBe(true);
  const combined = await Promise.all([reserve(pair), reserve(pair)]);
  const pairIds = combined.flatMap((c) => (c.ok ? c.steps.map((x) => x.id) : []));
  expect(new Set(pairIds).size).toBe(2);
  const daily = async () =>
    s.su.query("select day::text, generations from app.ai_usage_daily where user_id=$1 order by day", [
      s.anaId,
    ]);
  expect((await daily()).rows).toEqual([{ day: "2026-12-14", generations: 5 }]);
  const next = await night();
  expect((await asOwner((tx) => reserveGrowthCalls(tx, deps, next, privatePass, before))).ok).toBe(false);
  expect((await asOwner((tx) => reserveGrowthCalls(tx, deps, next, privatePass, after))).ok).toBe(true);
  expect((await daily()).rows[1]?.generations).toBe(1);
  expect(
    (
      await deps.core.db.withTenant({ organizationId: s.orgB, userId: s.leoId }, (tx) =>
        reserveGrowthCalls(tx, deps, next, privatePass, after),
      )
    ).ok,
  ).toBe(false);
  expect(s.requests()).toHaveLength(0);
});
it("never admits only one arm when a lower organization cap intervenes", async () => {
  const { night, deps, asOwner, enroll } = growthContext(s);
  await s.su.query(
    "insert into app.ai_chat_policies(organization_id,org_key_daily_generations) values ($1,1) on conflict (organization_id) do update set org_key_daily_generations=1",
    [s.orgA],
  );
  await enroll({ expectedVersion: 1, skills: true });
  const run = await night();
  const date = new Date("2026-12-16T00:00:00Z");
  expect(await asOwner((tx) => reserveGrowthCalls(tx, deps, run, pair, date))).toMatchObject({
    ok: false,
    reason: "quota",
  });
  const { rows } = await s.su.query("select id from app.memory_growth_steps where run_id=$1", [run.id]);
  expect(rows).toHaveLength(0);
});
