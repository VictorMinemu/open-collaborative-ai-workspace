import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { withPrivateCell } from "../../testing-private";
import { privatePost, startReview } from "../../testing-reviews";

const f = useBackground();
it("a private review requires a live connection, a single admission and an isolated reply path", async () => {
  const fixture = f.get(),
    { s, dm, personal } = fixture;
  const missing = await startReview(fixture);
  expect(await missing.lookup()).toHaveLength(0);
  expect((await missing.client.detail(missing.state.id)).lastResult).toBe("model_unavailable");
  await withPrivateCell(s, async (offer) => {
    const review = await startReview(fixture),
      claim = await review.event();
    expect(claim.connectionId).toBe(offer.connectionId);
    expect(await review.lookup()).toHaveLength(1);
    expect(JSON.stringify(await review.lookup())).not.toContain(review.state.terms.objective);
    const start = (lane = claim) => privatePost(s, lane, "/background/admit", lane);
    expect((await s.cell("/background/admit", claim)).status).toBe(404);
    expect((await start({ ...claim, laneId: randomUUID() })).status).toBe(404);
    expect((await start({ ...claim, agentId: s.scoutId })).status).toBe(404);
    const attempts = await Promise.all([start(), start()]);
    expect(attempts.map((x) => x.status).sort()).toEqual([200, 404]);
    expect(attempts.find((x) => x.status === 200)?.body).toMatchObject({
      turn: { tools: [], maxToolCalls: 0, maxWebCalls: 0 },
      references: [{ kind: "date", id: review.state.id }],
    });
    const origin = { eventId: claim.eventId, agentId: personal };
    for (const [path, body] of Object.entries({
      "/messages": {
        ...origin,
        conversationId: dm,
        text: "Unapproved publication",
        threadRootMessageId: null,
        idempotencyKey: randomUUID(),
      },
      "/typing": { ...origin, conversationId: dm, typing: true },
      "/tasks/start": { ...origin, goal: "Do more" },
      "/subagents/launch": { ...origin, name: "Extra", assignment: "Do more", requestId: randomUUID() },
    })) {
      expect((await privatePost(s, claim, path, body)).status).toBeGreaterThanOrEqual(400);
      expect((await s.cell(path, body)).status).toBeGreaterThanOrEqual(400);
    }
    const again = await startReview(fixture);
    const next = await again.event();
    await s.su.query("update app.agent_usage_daily set turns=100000 where agent_id=$1", [personal]);
    expect((await privatePost(s, next, "/background/admit", next)).status).toBe(404);
    expect((await again.client.detail(again.state.id)).lastResult).toBe("limit");
  });
});
