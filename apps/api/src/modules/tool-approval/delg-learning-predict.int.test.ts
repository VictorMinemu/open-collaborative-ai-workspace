import { expect, it } from "vitest";
import { adaptiveFixture, prepareLookup } from "../../testing-adaptive";

const get = adaptiveFixture();
it("observes a real clean call exactly once before any review, without executing or reusing a consent", async () => {
  const f = get(),
    s = await prepareLookup(f);
  await s.consent();
  const event = await s.next();
  expect((await s.call(event)).code).toBe("approval_required");
  const review = await s.request(event);
  expect((await s.call(event)).code).toBe("approval_pending");
  const predictions = (
    await f.su.query(
      "select p.*, t.consent_binding, r.status, r.decided_at from app.adaptive_predictions p join app.approval_requests r on r.id=p.approval_id join app.tool_call_approvals t on t.id=r.resource_id where p.event_id=$1",
      [event],
    )
  ).rows;
  expect(predictions).toHaveLength(1);
  expect(predictions[0]).toMatchObject({
    rule_id: s.ruleId,
    mode: "manual",
    eligible: true,
    reason: "eligible",
    approval_id: review.id,
    status: "pending",
    decided_at: null,
  });
  expect(predictions[0].action_digest).toMatch(/^[a-f0-9]{64}$/);
  expect(predictions[0].consent_binding).toMatch(/^adaptive_v1\./);
  expect(
    (await f.su.query("select id from app.adaptive_decisions where prediction_id=$1", [predictions[0].id]))
      .rowCount,
  ).toBe(0);
  expect(await f.stats()).toBe(0);
}, 120000);
