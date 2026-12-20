import { randomUUID } from "node:crypto";
import { ApprovalDetail, DelegateResult } from "@ocw/contracts";
import { beforeAll, expect, it } from "vitest";
import { delegatedEvent, realMandate } from "../../testing-delegation";
import { keysFixture } from "../../testing-keys";
import { toolPost } from "../../testing-keys-channel";
import { govern } from "../../testing-quorum";
import { approvalRow, decideAs } from "../../testing-tool-approvals";

const setup = keysFixture();
let pair: Awaited<ReturnType<typeof realMandate>>;
beforeAll(async () => {
  const f = setup();
  pair = await realMandate(f);
  await govern(f, {
    tool: "ocw_delegate_bot",
    groups: [{ seats: 1, selectors: [f.samId, f.luisId].map((userId) => ({ kind: "user", userId })) }],
  });
}, 150000);

async function prepare() {
  const f = setup(),
    name = `Team ${randomUUID().slice(0, 8)}`;
  const turn = await delegatedEvent(f, pair);
  const proposal = { operation: "create", unitId: f.salesEast, name };
  const result = await toolPost(f, "delegation/propose", { ...turn, proposal });
  const answer = DelegateResult.parse(result.body);
  if (answer.status !== "proposed") throw new Error("No pending delegation");
  const id = answer.approvalId;
  const detail = async () =>
    ApprovalDetail.parse((await f.marta.request("GET", `/api/v1/approvals/${id}`)).body);
  const row = await detail();
  expect(row.view.type).toBe("delegation");
  expect(row.view).not.toHaveProperty("canViewTarget");
  if (row.view.type !== "delegation") throw new Error("Expected the reviewed diff");
  const target = row.view.review.targetId;
  const effects = async () =>
    (
      await f.su.query(
        `select (select count(*)::int from app.agents where id=$1::uuid) as bots,
      (select count(*)::int from app.audit_events where action='agent.created' and resource_id=$1::text) as created,
      (select count(*)::int from app.audit_events where action='delegation.apply' and metadata->>'targetId'=$1::text and result='success') as applied,
      (select count(*)::int from app.stream_events where type='cell.config.changed' and payload->>'agentId'=$1::text) as notices`,
        [target],
      )
    ).rows[0];
  expect((await f.eve.request("GET", `/api/v1/approvals/${id}`)).status).toBe(404);
  return { id, target, effects, name, turn, detail, row };
}

it.each(["owner", "voter"])("applies the exact original request once with the %s first", async (order) => {
  const f = setup(),
    a = await prepare();
  expect(a.row.quorum?.requesterConfirmation?.confirmed).toBe(false);
  const [first, last] = order === "owner" ? ([f.marta, f.sam] as const) : ([f.sam, f.marta] as const);
  const submit = () => decideAs(f, last, a.id, "approved");
  expect(
    (
      await f.marta.request("POST", `/api/v1/approvals/${a.id}/decision`, {
        outcome: "approved",
        actionHash: a.row.actionHash,
        scope: "hour",
      })
    ).status,
  ).toBe(409);
  expect((await decideAs(f, first, a.id, "approved")).status).toBe(200);
  const [owner, reviewer] = await Promise.all([
    a.detail(),
    f.sam.request("GET", `/api/v1/approvals/${a.id}`).then((r) => ApprovalDetail.parse(r.body)),
  ]);
  for (const row of [owner, reviewer]) {
    expect(row.id).toBe(a.id);
    expect(row.actionHash).toBe(a.row.actionHash);
    expect(row.status).toBe("pending");
    expect(row.view).not.toHaveProperty("canViewTarget");
    expect(row.quorum?.required).toBe(1);
    expect(row.quorum?.completed).toBe(order === "voter" ? 1 : 0);
  }
  expect(owner.quorum?.requesterConfirmation).toEqual({
    confirmed: order === "owner",
    canConfirm: order === "voter",
  });
  expect(reviewer.quorum?.requesterConfirmation).toBeUndefined();
  expect(reviewer.quorum?.ownDecision).toBe(order === "voter" ? "approved" : null);
  expect(owner.viewerCan).toEqual(order === "owner" ? [] : ["decide"]);
  expect(reviewer.viewerCan).toEqual(order === "voter" ? [] : ["decide"]);
  expect(await a.effects()).toEqual({ bots: 0, created: 0, applied: 0, notices: 0 });
  const decisions = await Promise.all([submit(), submit()]);
  expect(decisions.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(await a.effects()).toEqual({ bots: 1, created: 1, applied: 1, notices: 1 });
  expect(
    (await f.su.query("select name,unit_id,created_by,owner_user_id from app.agents where id=$1", [a.target]))
      .rows[0],
  ).toEqual({ name: a.name, unit_id: f.salesEast, created_by: f.martaId, owner_user_id: f.martaId });
  expect((await approvalRow(f, a.id)).decided_by).toBe(order === "owner" ? f.samId : f.martaId);
  const completedOwner = await a.detail();
  const completedReviewer = ApprovalDetail.parse(
    (await f.sam.request("GET", `/api/v1/approvals/${a.id}`)).body,
  );
  for (const final of [completedOwner, completedReviewer]) {
    expect(final).toMatchObject({
      id: a.id,
      actionHash: a.row.actionHash,
      status: "applied",
      decidedBy: null,
      viewerCan: [],
    });
    expect(final.quorum).toMatchObject({ completed: 1, required: 1, state: "applied", canDecide: false });
  }
  expect(completedOwner.quorum?.requesterConfirmation).toEqual({ confirmed: true, canConfirm: false });
  expect(completedOwner.quorum?.ownDecision).toBeNull();
  expect(completedReviewer.quorum?.ownDecision).toBe("approved");
  expect(completedReviewer.quorum?.requesterConfirmation).toBeUndefined();
  const resource = `/api/v1/agents/${a.target}`;
  expect((await f.marta.request("GET", resource)).status).toBe(200);
  expect((await f.sam.request("GET", resource)).status).toBe(404);
  expect(completedOwner.view).toHaveProperty("canViewTarget", true);
  expect(completedReviewer.view).not.toHaveProperty("canViewTarget");
  // The settled approval remains attributable after the target disappears,
  // but does not establish a right to navigate to it.
  const removed = await f.su.query(
    "update app.agents set deleted_at = clock_timestamp() where id=$1 returning id",
    [a.target],
  );
  expect(removed.rowCount).toBe(1);
  const afterRemoval = await a.detail();
  expect(afterRemoval.status).toBe("applied");
  expect(afterRemoval.view).not.toHaveProperty("canViewTarget");
});

it("keeps one terminal decision when two last voters compete", async () => {
  const f = setup(),
    a = await prepare();
  await decideAs(f, f.marta, a.id, "approved");
  expect(
    (await Promise.all([f.sam, f.luis].map((actor) => decideAs(f, actor, a.id, "approved"))))
      .map((r) => r.status)
      .sort(),
  ).toEqual([200, 409]);
  expect(await a.effects()).toEqual({ bots: 1, created: 1, applied: 1, notices: 1 });
});
it("a single veto prevents application and the stored action can never replay", async () => {
  const f = setup(),
    a = await prepare();
  expect((await decideAs(f, f.sam, a.id, "denied")).status).toBe(200);
  expect((await decideAs(f, f.marta, a.id, "approved")).status).toBe(409);
  expect(await a.effects()).toEqual({ bots: 0, created: 0, applied: 0, notices: 0 });
});

it("checks Stop after the first vote", async () => {
  const f = setup(),
    a = await prepare();
  await decideAs(f, f.sam, a.id, "approved");
  await f.su.query(
    "update app.agent_turns set stopped_at=clock_timestamp(),stopped_by_user_id=user_id where event_id=$1",
    [a.turn.eventId],
  );
  expect((await decideAs(f, f.marta, a.id, "approved")).status).not.toBe(200);
  expect(await a.effects()).toEqual({ bots: 0, created: 0, applied: 0, notices: 0 });
});
