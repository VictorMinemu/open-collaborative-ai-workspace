import { GrowthSuggestion } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { observePattern, scheduleProposal } from "../../testing-growth-pattern";
import { growthContext } from "../../testing-growth-review";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
  await growthContext(s).enroll({ memory: false, patterns: true });
});
afterAll(async () => {
  await s?.stop();
});

it("validates three actual messages, schedule policy and private delivery before a single real proposal", async () => {
  const first = await observePattern(s, scheduleProposal(), 2);
  expect(await first.stage()).toBeNull();
  const third = await observePattern(s, scheduleProposal(), 1);
  expect(await third.stage(s.conv.ventas)).toBeNull();
  const proposed = await third.stage();
  if (!proposed) throw Error("Third observation not delivered");
  expect(await third.stage()).toBeNull();
  expect(proposed.action).toBe("automation");
  const stored = await s.su.query(
    `select d.event_id,d.target_kind,d.agent_id,d.run_as_user_id,d.status,a.kind,a.event_id as request_event,a.card_message_id,m.conversation_id,m.body,g.observations
 from app.automation_drafts d join app.approval_requests a on a.resource_id=d.id join app.messages m on m.id=a.card_message_id join app.memory_growth_suggestions g on g.id=d.growth_suggestion_id and g.approval_request_id=a.id where d.id=$1`,
    [proposed.draftId],
  );
  expect(stored.rows[0]).toMatchObject({
    event_id: null,
    target_kind: "dm",
    agent_id: s.nova,
    run_as_user_id: s.anaId,
    status: "pending",
    kind: "automation.create",
    request_event: null,
    card_message_id: proposed.messageId,
    conversation_id: s.conv.dm,
    observations: 3,
  });
  expect(stored.rows[0].body).not.toMatch(/Monday|upcoming topics/i);
  const history = await ok(s.ana.request("GET", `/api/v1/me/agents/${s.nova}/memory-review/runs`));
  const latest = await ok(
    s.ana.request("GET", `/api/v1/me/agents/${s.nova}/memory-review/runs/${history.runs[0].id}`),
  );
  expect(latest.suggestions).toMatchObject([
    { name: "Monday meeting", schedule: { cron: "0 9 * * 1", timeZone: "UTC" } },
  ]);
  expect(JSON.stringify(latest.suggestions)).not.toContain("upcoming topics");
  const card = await ok(s.ana.request("GET", `/api/v1/cards/${proposed.messageId}`));
  expect(card.automationReview?.draft).toMatchObject({
    name: "Monday meeting",
    instructions: "Prepare the upcoming topics.",
  });
  expect(await ok(s.ana.request("GET", `/api/v1/approvals/${proposed.approvalId}`))).toMatchObject({
    viewerCan: ["decide"],
    view: {
      type: "automation_draft",
      draft: {
        instructions: "Prepare the upcoming topics.",
        target: { kind: "dm" },
        schedule: { cron: "0 9 * * 1", timeZone: "UTC" },
      },
    },
  });
  for (const bad of [
    scheduleProposal("Bad cron", "bad cron"),
    scheduleProposal("Too frequent", "* * * * *"),
    scheduleProposal("Invalid zone", "0 12 * * 1", "No/Such_Zone"),
  ]) {
    expect(await (await observePattern(s, bad)).stage()).toBeNull();
  }
  const allowed = scheduleProposal();
  for (const extra of [
    { target: { kind: "here" } },
    { action: "webhook" },
    { preapprovedTools: ["send"] },
    { agentId: s.scout },
  ])
    expect(GrowthSuggestion.safeParse({ ...allowed, draft: { ...allowed.draft, ...extra } }).success).toBe(
      false,
    );
  expect(
    (await s.su.query("select id from app.automation_drafts where agent_id=$1", [s.nova])).rows,
  ).toHaveLength(1);
  expect((await s.su.query("select id from app.automations where agent_id=$1", [s.nova])).rows).toHaveLength(
    0,
  );
});
