import type { GrowthPattern, GrowthSuggestion } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { growthContext } from "../../testing-growth-review";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";
import { loadGrowthEvidence } from "./evidence";
import { reserveGrowthPattern } from "./patterns";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
const suggestion: GrowthSuggestion = {
  action: "automation",
  pattern: "Weekly Briefing",
  draft: {
    name: "Briefing",
    instructions: "Summarize",
    schedule: { cron: "0 12 * * 1", timeZone: "UTC" },
    target: { kind: "dm" },
  },
};
it("reserves once after three distinct live observations, across windows and after dismissal", async () => {
  const { enroll, asOwner, deps, night } = growthContext(s);
  await enroll({ memory: false, patterns: true });
  const post = () => s.post("Write a weekly briefing");
  const first = await post();
  await post();
  const collect = async () => {
    const run = await night();
    const pack = await asOwner((tx) => loadGrowthEvidence(tx, deps, run, "private"));
    if (!pack) throw new Error("fixture has no authorized sources");
    const pattern: GrowthPattern = {
      action: "automation",
      pattern: "weekly   briefing",
      sources: pack.sources.map((r) => r.id),
    };
    return (request = pattern) =>
      asOwner((tx) => reserveGrowthPattern(tx, deps, run, pack, [request], suggestion));
  };
  let claim = await collect();
  expect(await claim()).toBeNull();
  expect(
    await claim({ action: "automation", pattern: "weekly briefing", sources: ["s1", "s2", "s999"] }),
  ).toBeNull();
  await ok(
    s.ana.request("PATCH", `/api/v1/messages/${first}`, {
      body: "Write that weekly briefing",
      learningInput: { kind: "typed" },
    }),
  );
  claim = await collect();
  expect(await claim()).toBeNull();
  await post();
  claim = await collect();
  const result = (await Promise.all([claim(), claim()])).filter((r) => r !== null);
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({ observations: 3, state: "pending" });
  expect(JSON.stringify(result[0])).not.toContain("Write a weekly briefing");
  const counter = () =>
    s.su.query("select count(*)::int as n from app.automations where organization_id=$1", [s.orgA]);
  expect((await counter()).rows[0].n).toBe(0);
  await s.su.query(
    "update app.memory_growth_suggestions set state='declined',decided_at=clock_timestamp() where id=$1",
    [result[0]!.id],
  );
  await post();
  await post();
  expect(await (await collect())()).toBeNull();
  await post();
  expect(await (await collect())()).toMatchObject({ observations: 3 });
  expect((await counter()).rows[0].n).toBe(0);
});
