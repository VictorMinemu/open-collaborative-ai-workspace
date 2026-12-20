import { afterAll, beforeAll, expect, it } from "vitest";
import { eventually } from "../../testing-device";
import { growthContext } from "../../testing-growth-review";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { dispatchGrowth } from "./dispatch";
import { reviewRecipe } from "./review-request";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
it("settles one response for a race and retains usage after malformed, interrupted and revoked calls", async () => {
  const { night, deps, enroll } = growthContext(s);
  await enroll({ style: true });
  let day = 0;
  const attempt = async (stage: "private" | "style", message: string, expected: string) => {
    const id = await s.post(message);
    const run = await night();
    day++;
    const at = new Date(Date.UTC(2026, 11, 14 + day));
    const fire = () => dispatchGrowth(deps, run, reviewRecipe(stage), { now: () => at });
    const count = s.requests().length;
    const a = fire(),
      b = fire();
    if (expected === "consent_changed") {
      await eventually(() => Promise.resolve(s.requests().length > count));
      await enroll({ enabled: false, expectedVersion: 1, style: true });
    }
    const result = await Promise.all([a, b]);
    if (expected === "ok") expect(result.filter((x) => x.ok)).toHaveLength(1);
    else expect(result).toContainEqual(expect.objectContaining({ ok: false, reason: expected }));
    await fire();
    expect(s.requests().length).toBe(count + 1);
    const q = await s.su.query(
      `select g.state,g.usage,u.requester_user_id,u.kind,u.estimated
    from app.memory_growth_steps g left join app.ai_usage_records u on u.subject_id=g.id where g.run_id=$1`,
      [run.id],
    );
    expect(q.rows).toEqual([
      expect.objectContaining({
        requester_user_id: s.anaId,
        kind: "memory_review",
        usage: expect.any(Object),
      }),
    ]);
    if (expected === "interrupted") expect(q.rows[0].estimated).toBe(true);
    await s.ana.request("DELETE", `/api/v1/messages/${id}`);
  };
  await attempt("private", "Summarize this project", "ok");
  await attempt("private", "[[growth:malformed]]", "invalid_output");
  await attempt("style", "[[growth:interrupted]]", "interrupted");
  await attempt("style", "[[growth:delay]]", "consent_changed");
});
