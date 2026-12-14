import { DEFAULT_RESEARCH_LIMITS } from "@ocw/contracts";
import { expect, it } from "vitest";
import { quote, useResearch } from "../../testing-research";
import { ok, type Res } from "../../testing-sandbox";

const f = useResearch();
async function limits(patch: Partial<typeof DEFAULT_RESEARCH_LIMITS.standard>) {
  const admin = f.stack().victor;
  const url = "/api/v1/web-research/settings";
  const { version } = await ok(admin.request("GET", url) as Promise<Res>);
  return admin.request("PATCH", url, {
    version,
    researchLimits: {
      ...DEFAULT_RESEARCH_LIMITS,
      standard: { ...DEFAULT_RESEARCH_LIMITS.standard, ...patch },
    },
  });
}
it("counts each query, uses no ordinary turn counters and delivers a partial exactly at the lowered search limit", async () => {
  expect((await limits({ searches: 7 })).status).toBe(422);
  expect((await limits({ searches: 2 })).status).toBe(200);
  const t = await f.start();
  const e = await t.collect();
  expect((await t.call(e, "web/search", { queries: ["zqempty a", "zqempty b", "zqempty c"] })).status).toBe(
    429,
  );
  expect((await t.run()).searches_used).toBe(0);
  const result = await t.call(e, "web/search", {
    queries: ["zqempty one", "zqempty two"],
    kind: "quick_fact",
  });
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  expect(await t.run()).toMatchObject({
    max_searches: 2,
    searches_used: 2,
    reads_used: 1,
    phase: "partial",
    end_reason: "searches",
  });
  expect((await t.card()).research.budgets).toMatchObject({
    turns: { used: 3, limit: 8 },
    searches: { used: 2, limit: 2 },
    reads: { used: 1, limit: 12 },
    minutes: { limit: 3 },
  });
  const turn = await t.s.su.query(
    "select web_searches,web_pages,tool_calls,tainted from app.agent_turns where event_id=$1",
    [e.eventId],
  );
  expect(turn.rows[0]).toEqual({ web_searches: 0, web_pages: 0, tool_calls: 0, tainted: true });
  expect((await t.messages()).find((m) => m.research)?.body).toContain(quote);
  expect(
    (
      await t.s.su.query(
        "select metadata from app.audit_events where resource_id=$1 and action='research.partial'",
        [t.id],
      )
    ).rows,
  ).toHaveLength(1);
}, 60_000);
it("caps competing reads and closes the report on the last page", async () => {
  expect((await limits({ reads: 1 })).status).toBe(200);
  const t = await f.start();
  const e = await t.planned();
  const calls = await Promise.all([1, 2].map(() => t.call(e, "web/read", { targets: [f.page()] })));
  expect(calls.filter((r) => r.status === 200)).toHaveLength(1);
  expect(await t.run()).toMatchObject({ reads_used: 1, end_reason: "reads", phase: "partial" });
  expect((await t.messages()).filter((m) => m.research)).toHaveLength(1);
}, 60_000);
it("at the turn limit the task cannot fall back to a generic nudge", async () => {
  expect((await limits({ turns: 1 })).status).toBe(200);
  const t = await f.start();
  await t.done(t.event);
  expect(await t.run()).toMatchObject({ phase: "partial", end_reason: "turns" });
  expect((await t.task()).status).toBe("stopped");
});
