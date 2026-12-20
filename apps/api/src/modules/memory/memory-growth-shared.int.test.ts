import { afterAll, beforeAll, expect, it } from "vitest";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { readPair } from "./testing-growth-proposals";
import { stagedTeamChange } from "./testing-growth-shared";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
it("stages an independent shared pass through one real server decision, with the run as origin and no invented session", async () => {
  const { id, detail, route, run, apply } = await stagedTeamChange(s);
  expect(s.requests("shared")).toHaveLength(1);
  expect(JSON.stringify(s.requests())).not.toContain("Private owner detail");
  expect(await readPair(s)).toHaveLength(0);
  expect(detail).toMatchObject({
    kind: "memory.write",
    status: "pending",
    view: { type: "memory_proposal", proposal: { op: "create", path: "MEMORY.md" } },
  });
  expect(detail.headline?.requester).toContain("Memory review");
  expect((await s.mia.request("GET", route)).status).toBe(404);
  expect((await s.leo.request("GET", route)).status).toBe(404);
  expect((await apply()).ok).toBe(false);
  const associated = (
    await s.su.query(
      `select a.event_id, a.card_message_id, p.requested_for_user_id,p.requested_by_agent_id,p.event_id as origin_event,
  g.run_id,g.action,g.approval_request_id from app.approval_requests a join app.memory_proposals p on a.resource_id=p.id
  join app.memory_growth_suggestions g on g.id=p.growth_suggestion_id where a.id=$1`,
      [id],
    )
  ).rows;
  expect(associated).toEqual([
    {
      event_id: null,
      card_message_id: null,
      requested_for_user_id: s.anaId,
      requested_by_agent_id: null,
      origin_event: null,
      run_id: run.id,
      action: "memory",
      approval_request_id: id,
    },
  ]);
  const audits = await s.su.query(
    "select metadata from app.audit_events where action='memory.proposal_created' and metadata->>'approvalId'=$1",
    [id],
  );
  expect(audits.rows[0]?.metadata).toMatchObject({ source: "memory_review", runId: run.id });
  expect(JSON.stringify(audits.rows)).not.toMatch(/weekly-log|MEMORY\.md|workSessionId|brief summary/u);
});
