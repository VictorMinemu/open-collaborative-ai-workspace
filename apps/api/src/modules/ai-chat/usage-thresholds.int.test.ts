import { DEFAULT_AI_CHAT_POLICY } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { consumeGeneration } from "./limits";
import { recordBudgetCrossings } from "./usage-thresholds";

let s: SandboxStack;
beforeAll(async () => {
  s = await startSandboxStack();
});
afterAll(async () => {
  await s?.stop();
});
const as = <T>(fn: (tx: Tx) => Promise<T>, userId = s.samId) =>
  s.stack.built.core.db.withTenant({ organizationId: s.orgA, userId }, fn);
it("records both crossed bands atomically but delivers the highest applicable level once per payer and policy day", async () => {
  const core = s.stack.built.core;
  const input = {
    userId: s.samId,
    policyDay: "2026-12-11",
    budget: "org_key.cost" as const,
    limit: 100,
    enabled: true,
    notices: core.notices,
  };
  const fire = (used: number) => as((tx) => recordBudgetCrossings(tx, { ...input, used }));
  await fire(79);
  await Promise.all([fire(96), fire(96)]);
  await fire(96);
  const bands = await s.su.query("select band from app.usage_bands where owner_user_id=$1 order by band", [
    s.samId,
  ]);
  expect(bands.rows).toEqual([{ band: 80 }, { band: 95 }]);
  const notices = async () =>
    (
      await s.su.query(
        "select title,body,link_kind,source_ref_type from app.notices where user_id=$1 and kind='usage.budget'",
        [s.samId],
      )
    ).rows;
  expect(await notices()).toEqual([
    expect.objectContaining({
      body: expect.stringContaining("At least 95% of today's budget used"),
      link_kind: "usage",
      source_ref_type: "usage_band",
    }),
  ]);
  await as((tx) =>
    recordBudgetCrossings(tx, { ...input, policyDay: "2026-12-12", used: 100, private: true }),
  );
  expect(await notices()).toHaveLength(1);
  await as((tx) => recordBudgetCrossings(tx, { ...input, policyDay: "2026-12-13", used: 81 }));
  expect(await notices()).toHaveLength(2);
});
it("uses the product request counter for the member plan and refuses a concurrent request over its cap", async () => {
  const policy = { ...DEFAULT_AI_CHAT_POLICY, planDailyGenerations: 5, chatgptPlanEnabled: true };
  const opts = {
    now: new Date("2026-12-12T01:01:01Z"),
    policy,
    backendClass: "chatgpt_plan" as const,
    userId: s.victorId,
    notices: s.stack.built.core.notices,
  };
  const results = await Promise.all(
    Array.from({ length: 7 }, () => as((tx) => consumeGeneration(tx, opts), s.victorId)),
  );
  expect(results.filter((r) => r.ok)).toHaveLength(5);
  expect(
    (
      await s.su.query("select budget,band from app.usage_bands where owner_user_id=$1 order by band", [
        s.victorId,
      ])
    ).rows,
  ).toEqual([
    { budget: "chatgpt_plan.requests", band: 80 },
    { budget: "chatgpt_plan.requests", band: 95 },
  ]);
  expect(
    (await s.su.query("select id from app.notices where user_id=$1 and kind='usage.budget'", [s.victorId]))
      .rowCount,
  ).toBe(2);
});
