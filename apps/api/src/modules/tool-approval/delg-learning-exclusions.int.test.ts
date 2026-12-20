import { expect, it } from "vitest";
import { adaptiveFixture, prepareLookup } from "../../testing-adaptive";
import { ok, storedAction } from "../../testing-tool-approvals";

const get = adaptiveFixture();
it("keeps the ordinary floor for taint, another record and a later mandatory rule", async () => {
  const f = get(),
    s = await prepareLookup(f);
  await s.consent();
  for (const state of ["tainted", "member_data", "session_output_read", "other record"]) {
    const event = await s.next();
    if (state !== "other record")
      await f.su.query(`update app.agent_turns set ${state}=true where event_id=$1`, [event]);
    const call = await s.call(event, { arguments: { id: state === "other record" ? 18 : 17 } });
    expect(call.code).toBe("approval_required");
    const request = await s.request(event);
    expect((await storedAction(f, request.id)).requester_decides).toBe(true);
    expect(
      (await f.su.query("select id from app.adaptive_predictions where event_id=$1", [event])).rowCount,
    ).toBe(0);
  }
  const policy = await ok(
    f.victor.request("POST", "/api/v1/tool-approval-policies", {
      scopeUnitId: null,
      toolPattern: s.tool,
      mode: "always",
      approverKind: "admins",
    }),
    201,
  );
  const current = await s.next();
  expect((await s.call(current)).code).toBe("approval_required");
  expect((await storedAction(f, (await s.request(current)).id)).policy_id).toBe(policy.id);
  expect(
    (await f.su.query("select id from app.adaptive_predictions where event_id=$1", [current])).rowCount,
  ).toBe(0);
  // Removing this stronger policy again cannot restore an earlier discretionary enrollment.
  expect(
    (
      await f.victor.request(
        "DELETE",
        `/api/v1/tool-approval-policies/${policy.id}?expectedVersion=${policy.version}`,
      )
    ).status,
  ).toBe(204);
  const state = (
    await f.su.query(
      "select suspended_at is not null as stopped,revision from app.adaptive_rules where id=$1",
      [s.ruleId],
    )
  ).rows[0];
  expect(state).toEqual({ stopped: true, revision: 3 });
  expect(await f.stats()).toBe(0);
}, 120000);
