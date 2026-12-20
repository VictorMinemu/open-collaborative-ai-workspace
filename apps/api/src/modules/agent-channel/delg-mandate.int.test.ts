import { randomUUID } from "node:crypto";
import { DelegateResult } from "@ocw/contracts";
import { beforeAll, expect, it } from "vitest";
import { delegatedEvent, realMandate } from "../../testing-delegation";
import { keysFixture } from "../../testing-keys";
import { toolPost } from "../../testing-keys-channel";
import { decideAs } from "../../testing-tool-approvals";

const setup = keysFixture();
let pair: Awaited<ReturnType<typeof realMandate>>;
beforeAll(async () => {
  pair = await realMandate(setup());
}, 150000);
async function ready() {
  const f = setup(),
    turn = await delegatedEvent(f, pair);
  const proposal = { operation: "create", name: `New ${randomUUID().slice(0, 8)}`, unitId: f.salesEast };
  const call = (extra: Record<string, unknown> = {}) =>
    toolPost(f, "delegation/propose", { ...turn, proposal, ...extra });
  const counts = async () =>
    (
      await f.su.query(
        `select tool_calls as charged,
    (select count(*)::int from app.delegated_actions where event_id=$1) as proposals,
    (select count(*)::int from app.approval_requests where event_id=$1) as approvals
     from app.agent_turns where event_id=$1`,
        [turn.eventId],
      )
    ).rows[0];
  return { f, turn, proposal, call, counts };
}
it("reserves one proposal, charges once for concurrent exact retries and refuses changed input or actor", async () => {
  const { f, proposal, call, counts } = await ready();
  const [a, b] = await Promise.all([call(), call()]);
  expect(a.status).toBe(200);
  expect(a.body).toEqual(b.body);
  const saved = DelegateResult.parse(a.body);
  if (saved.status !== "proposed") throw new Error("Expected a private request");
  expect(Object.keys(a.body).sort()).toEqual(["approvalId", "status"]);
  expect((await call({ proposal: { ...proposal, name: "Replacement" } })).status).toBe(409);
  expect((await call({ agentId: f.keeperId })).status).toBe(404);
  expect(await counts()).toEqual({ charged: 1, proposals: 1, approvals: 1 });
  expect((await f.su.query("select id from app.agents where name=$1", [proposal.name])).rowCount).toBe(0);
  expect((await decideAs(f, f.marta, saved.approvalId, "approved")).status).toBe(200);
  expect((await f.su.query("select id from app.agents where name=$1", [proposal.name])).rowCount).toBe(1);
  expect((await call()).body).not.toEqual(a.body);
});
it("does not accept an untrusted, stopped or substituted turn even when the cell saw an offer", async () => {
  for (const state of [
    "tainted=true",
    "member_data=true",
    "session_output_read=true",
    "origin_kind='reply_mode'",
    "stopped_at=clock_timestamp(),stopped_by_user_id=user_id",
  ]) {
    const { f, turn, call, counts } = await ready();
    await f.su.query(`update app.agent_turns set ${state} where event_id=$1`, [turn.eventId]);
    expect((await call()).body).not.toHaveProperty("approvalId");
    expect(await counts()).toEqual({ charged: 0, proposals: 0, approvals: 0 });
  }
});
it("keeps changes in field masks and rejects a withdrawn mandate before retry", async () => {
  const { f, proposal, call, counts } = await ready();
  expect((await call({ proposal: { ...proposal, instructions: "Override" } })).status).toBe(400);
  expect((await call({ proposal: { ...proposal, unitId: null } })).body).not.toHaveProperty("approvalId");
  const result = await call();
  expect(result.body).toHaveProperty("approvalId");
  expect(
    (
      await f.marta.request("POST", `/api/v1/delegations/${pair.mandate.id}/revoke`, {
        revision: pair.mandate.revision,
      })
    ).status,
  ).toBe(200);
  expect((await call()).body).not.toHaveProperty("approvalId");
  expect(await counts()).toEqual({ charged: 1, proposals: 1, approvals: 1 });
});
