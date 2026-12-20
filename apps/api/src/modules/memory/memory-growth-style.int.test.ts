import { afterAll, beforeAll, expect, it } from "vitest";
import { growthContext } from "../../testing-growth-review";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";
import { dispatchGrowth } from "../memory-growth/dispatch";
import { reviewRecipe } from "../memory-growth/review-request";
import { suggestStyle } from "./testing-growth-style";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
it("runs a separate style-only request, renders one private card and refuses both stale decision paths", async () => {
  const { run, peek, save, read, approvalId, messageId, cardMessageId, route } = await suggestStyle(s);
  expect(s.requests()).toHaveLength(1);
  const sent = JSON.stringify(s.requests("style"));
  expect(sent).toContain("I like short sentences");
  expect(sent).not.toMatch(/Generated words|peer's writing|projections\.md|weekly-log|Incoming orders/u);
  expect(await peek(s.samId)).toBeUndefined();
  expect(await peek()).toMatchObject({
    origin: "memory_review",
    sections: { howToTalkToYou: expect.stringContaining("Lead with a brief summary") },
    state: "pending",
    agentName: null,
  });
  const q = await s.su.query(
    "select event_id,requested_by_agent_id,card_message_id from app.approval_requests where id=$1",
    [approvalId],
  );
  expect(q.rows).toEqual([{ event_id: null, requested_by_agent_id: s.nova, card_message_id: cardMessageId }]);
  expect((await read()).status).toBe(404);
  expect((await s.sam.request("POST", route, { baseVersion: null })).status).toBe(404);
  const info = await ok(s.ana.request("GET", `/api/v1/approvals/${approvalId}`));
  await ok(s.ana.request("DELETE", `/api/v1/messages/${messageId}`));
  expect(await peek()).toBeUndefined();
  expect([404, 409]).toContain((await save()).status);
  expect([403, 404, 409]).toContain(
    (
      await s.ana.request("POST", `/api/v1/approvals/${approvalId}/decision`, {
        outcome: "approved",
        actionHash: info.actionHash,
      })
    ).status,
  );
  expect((await read()).status).toBe(404);
  expect(
    (
      await s.su.query(
        "select count(*)::int n from app.memory_files where scope_id=$1 and lower(path) in ('memory.md','weekly-log.md')",
        [s.ids.anaScope],
      )
    ).rows[0].n,
  ).toBe(0);
  const { deps } = growthContext(s);
  expect(await dispatchGrowth(deps, run, reviewRecipe("private"))).toMatchObject({ ok: false });
  expect(s.requests()).toHaveLength(1);
});
