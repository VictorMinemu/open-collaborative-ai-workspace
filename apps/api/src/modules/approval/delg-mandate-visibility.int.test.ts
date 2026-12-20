import { randomUUID } from "node:crypto";
import { ApprovalDetail, ApprovalList, DelegateResult, InboxList } from "@ocw/contracts";
import { beforeAll, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { delegatedEvent, realMandate } from "../../testing-delegation";
import { keysFixture } from "../../testing-keys";
import { toolPost } from "../../testing-keys-channel";
import { govern, policyPath } from "../../testing-quorum";
import { approvalRow, decideAs, ok } from "../../testing-tool-approvals";

const setup = keysFixture();
let pair: Awaited<ReturnType<typeof realMandate>>;
let policy: Awaited<ReturnType<typeof govern>>;
const groups = [{ seats: 1, selectors: [{ kind: "org_role" as const, role: "standard" as const }] }];
beforeAll(async () => {
  const f = setup();
  pair = await realMandate(f);
  policy = await govern(f, { tool: "ocw_delegate_bot", groups });
}, 150000);
async function issue() {
  const f = setup();
  const event = await delegatedEvent(f, pair);
  const name = `Ridge ${randomUUID().slice(0, 8)}`;
  const result = DelegateResult.parse(
    (
      await toolPost(f, "delegation/propose", {
        ...event,
        proposal: { operation: "create", unitId: f.salesEast, name },
      })
    ).body,
  );
  if (result.status !== "proposed") throw new Error("No change proposed");
  const id = result.approvalId;
  const item = async (actor: TestClient) =>
    InboxList.parse(await ok(actor.request("GET", "/api/v1/approvals-inbox"))).items.find(
      (i) => i.type === "approval" && i.approval.id === id,
    );
  const detail = (actor: TestClient) => actor.request("GET", `/api/v1/approvals/${id}`);
  const list = async (actor: TestClient) =>
    ApprovalList.parse(
      await ok(
        actor.request("GET", "/api/v1/approvals?role=decider&status=pending&kind=agent.delegate_change"),
      ),
    ).items.filter((i) => i.id === id);
  return { f, event, id, name, item, detail, list };
}

it("keeps the unreadable source neutral but permits a separate exact review without a chat link", async () => {
  const { f, id, name, event, item, detail, list } = await issue();
  expect((await item(f.marta))?.pointer).toMatchObject({ conversationId: pair.dmId });
  const remote = await item(f.sam);
  expect(remote).toMatchObject({
    type: "approval",
    decision: "open",
    pointer: null,
    approval: { id, requestedBy: { agentId: null, userId: null, displayName: "Action request" } },
  });
  for (const value of [name, pair.dmId, pair.agentId, f.martaId, "Marta Gil", event.eventId])
    expect(JSON.stringify(remote)).not.toContain(value);
  expect(await list(f.sam)).toHaveLength(1);
  const authorized = ApprovalDetail.parse((await detail(f.sam)).body);
  expect(authorized.view).toMatchObject({ type: "delegation", review: { change: { after: { name } } } });
  for (const value of [
    pair.dmId,
    event.eventId,
    "Please review",
    "sessionId",
    "authorityDigest",
    "eligibleIds",
  ])
    expect(JSON.stringify(authorized)).not.toContain(value);
  for (const stranger of [f.victor, f.eve]) {
    expect((await detail(stranger)).status).toBe(404);
    expect(await item(stranger)).toBeUndefined();
    expect(await list(stranger)).toEqual([]);
  }
  for (const extra of [
    { actionHash: "0".repeat(64) },
    { scope: "always" },
    { note: "Not a delegation field" },
  ]) {
    const refused = await f.sam.request("POST", `/api/v1/approvals/${id}/decision`, {
      outcome: "approved",
      actionHash: authorized.actionHash,
      ...extra,
    });
    expect(refused.status).not.toBe(200);
    expect(await item(f.sam)).toBeDefined();
  }
  expect((await decideAs(f, f.sam, id, "approved")).status).toBe(200);
  expect(await item(f.sam)).toBeUndefined();
  expect(await item(f.marta)).toBeDefined();
  expect((await decideAs(f, f.marta, id, "approved")).status).toBe(200);
  expect((await approvalRow(f, id)).status).toBe("applied");
});

it("a reviewer losing the qualifying role cannot see or finish a pending action", async () => {
  const { f, id, item, detail } = await issue();
  expect((await decideAs(f, f.marta, id, "approved")).status).toBe(200);
  expect(await item(f.luis)).toBeDefined();
  await f.su.query("update app.org_members set role='lead' where organization_id=$1 and user_id=$2", [
    f.orgA,
    f.luisId,
  ]);
  expect((await detail(f.luis)).status).toBe(404);
  expect(await item(f.luis)).toBeUndefined();
  expect((await decideAs(f, f.luis, id, "approved")).status).not.toBe(200);
  expect((await approvalRow(f, id)).consumed_at).toBeNull();
});

it("a real policy revision between people cannot consume a pending request", async () => {
  const { f, id, name } = await issue();
  expect((await decideAs(f, f.sam, id, "approved")).status).toBe(200);
  const update = await f.victor.request("PATCH", `${policyPath}/${policy.id}`, {
    expectedVersion: policy.version,
    quorum: { version: 1, groups: [{ seats: 1, selectors: [{ kind: "user", userId: f.samId }] }] },
  });
  expect(update.status).toBe(200);
  expect((await decideAs(f, f.marta, id, "approved")).status).not.toBe(200);
  expect((await approvalRow(f, id)).consumed_at).toBeNull();
  expect((await f.su.query("select id from app.agents where name=$1", [name])).rowCount).toBe(0);
});
