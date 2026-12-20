import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { withPrivateCell } from "../../testing-private";
import { privatePost, startReview } from "../../testing-reviews";

const f = useBackground();
it("accepts only current checked facts, preserves ambiguous decisions and refuses late or forged results", async () => {
  const fixture = f.get(),
    { s } = fixture;
  await withPrivateCell(s, async () => {
    const run = async () => {
      const review = await startReview(fixture);
      const claim = await review.event(),
        grant = await review.admit();
      const criterionId = review.state.terms.criteria[0]!.id;
      const item = { criterionId, outcome: "met", references: grant.references };
      const send = (extra: Record<string, unknown> = {}) =>
        privatePost(s, claim, "/background/result", {
          ...claim,
          assessment: { items: [{ ...item, ...extra }] },
        });
      return { ...review, claim, item, send };
    };
    const a = await run();
    expect((await a.send({ summary: "Untrusted text" })).status).toBe(400);
    expect((await a.send({ criterionId: randomUUID() })).status).toBeGreaterThanOrEqual(400);
    expect(
      (await a.send({ references: [{ ...a.item.references[0], id: randomUUID() }] })).status,
    ).toBeGreaterThanOrEqual(400);
    expect((await a.send()).body).toEqual({ ok: true });
    expect((await a.send()).status).toBeGreaterThanOrEqual(400);
    expect(await a.client.detail(a.state.id)).toMatchObject({
      status: "active",
      criteria: [{ outcome: "review" }],
      lastResult: "needs_review",
    });
    const b = await run();
    const paused = await b.client.apply(b.state, "pause");
    expect((await b.send()).status).toBeGreaterThanOrEqual(400);
    expect(await b.client.detail(b.state.id)).toEqual(paused);
    const [record] = (
      await s.su.query(
        "select x.state,t.stopped_at from app.background_executions x inner join app.agent_turns t using(event_id) where x.event_id=$1",
        [b.claim.eventId],
      )
    ).rows;
    expect(record.state).toBe("cancelled");
    expect(record.stopped_at).not.toBeNull();
    const lost = await run();
    const done = () =>
      privatePost(s, lost.claim, `/turns/${lost.claim.eventId}/done`, {
        agentId: lost.claim.agentId,
        outcome: "failed",
      });
    expect((await done()).status).toBe(200);
    expect((await done()).status).toBe(200);
    expect((await lost.send()).status).toBe(404);
    expect((await lost.client.detail(lost.state.id)).lastResult).toBe("interrupted");
  });
});
