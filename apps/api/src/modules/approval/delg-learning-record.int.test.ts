import { expect, it } from "vitest";
import { adaptiveFixture, prepareLookup } from "../../testing-adaptive";
import { decideAs, ok } from "../../testing-tool-approvals";

const get = adaptiveFixture();
it("counts only the approved effect on the returned event and retains a later veto", async () => {
  const f = get(),
    s = await prepareLookup(f);
  await s.consent();
  for (const actor of [f.marta, f.luis]) {
    const event = await s.next();
    expect((await s.call(event)).code).toBe("approval_required");
    const request = await s.request(event);
    await ok(decideAs(f, actor, request.id, "approved"));
    const returned = await s.returned(request.card_message_id);
    expect(returned).not.toBe(event);
    // An API clock even a few milliseconds ahead of PostgreSQL can
    // otherwise make a successful lookup appear to postdate its evidence.
    // Observe the real statement's bounds without changing either clock.
    await f.su.query(`create function app.assert_delg_completion_clock() returns trigger language plpgsql as $$
      begin
        if new.completed_at<statement_timestamp() or new.completed_at>clock_timestamp() then
          raise exception 'completion outside its database statement';
        end if;
        return new;
      end $$;
      create trigger assert_delg_completion_clock before update of completed_at on app.agent_tool_calls
      for each row when (new.status='ok' and old.completed_at is null) execute function app.assert_delg_completion_clock()`);
    try {
      const result = await s.call(returned);
      expect(result.status, result.code).toBe(200);
    } finally {
      await f.su.query(
        "drop trigger assert_delg_completion_clock on app.agent_tool_calls;drop function app.assert_delg_completion_clock()",
      );
    }
    expect((await s.call(returned)).status).not.toBe(200);
    const effects = (
      await f.su.query(
        "select e.*,e.action_digest=p.action_digest same,t.approval_id,t.status,t.completed_at<=e.created_at as ordered from app.adaptive_predictions p join app.adaptive_effects e on e.prediction_id=p.id join app.agent_tool_calls t on t.id=e.execution_id where p.approval_id=$1",
        [request.id],
      )
    ).rows;
    expect(effects).toHaveLength(1);
    expect(effects[0]).toMatchObject({
      event_id: returned,
      result: "succeeded",
      same: true,
      ordered: true,
      approval_id: request.id,
      status: "ok",
    });
  }
  expect(await f.stats()).toBe(2);
  const event = await s.next();
  expect((await s.call(event)).code).toBe("approval_required");
  await ok(decideAs(f, f.marta, (await s.request(event)).id, "denied"));
  expect((await s.call(await s.next())).code).toBe("approval_denied");
  expect(
    (
      await f.su.query(
        "select h.reason from app.adaptive_holds h join app.adaptive_rules r on r.family_id=h.family_id where r.id=$1",
        [s.ruleId],
      )
    ).rows,
  ).toEqual([{ reason: "denied" }]);
  expect(await f.stats()).toBe(2);
}, 120000);
