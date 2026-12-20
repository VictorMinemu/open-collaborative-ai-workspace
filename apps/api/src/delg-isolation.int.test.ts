import { randomUUID } from "node:crypto";
import {
  ApprovalDetail,
  DelegateResult,
  DelegationMandate,
  DelegationMandates,
  delegationConfirmationChoices,
  privateAction,
  TransferResult,
} from "@ocw/contracts";
import { beforeAll, expect, it } from "vitest";
import {
  delegatedEvent,
  grantDelegation,
  orderedDelegationCalls,
  ownDelegationBot,
  privateChange,
  realMandate,
} from "./testing-delegation";
import { keysFixture } from "./testing-keys";
import { toolPost } from "./testing-keys-channel";
import { govern } from "./testing-quorum";
import { decideAs, ok } from "./testing-tool-approvals";
import {
  privateTransferSource,
  readyTeam,
  reviewTransfer,
  transferApi,
  transferChoices,
} from "./testing-transfers";

const setup = keysFixture();
beforeAll(async () => {
  const f = setup();
  await govern(f, {
    tool: "ocw_delegate_bot",
    groups: [{ seats: 1, selectors: [{ kind: "user", userId: f.samId }] }],
  });
}, 120000);

it.each(["withdraw", "consume"])(
  "orders grant withdrawal and the last quorum decision with %s first",
  async (first) => {
    const f = setup();
    const org = first === "consume";
    const owner = org ? { client: f.victor, userId: f.victorId } : { client: f.marta, userId: f.martaId };
    const selection = { operation: "create" as const, unitId: org ? null : f.salesEast };
    const pair = await realMandate(f, { owner, selection });

    const name = `Summer ${randomUUID().slice(-6)}`;
    const event = await delegatedEvent(f, pair);
    const call = DelegateResult.parse(
      await ok(toolPost(f, "delegation/propose", { ...event, proposal: { ...selection, name } })),
    );
    if (call.status !== "proposed") throw new Error("Expected an admitted change");
    const path = `/api/v1/approvals/${call.approvalId}`;
    const detail = ApprovalDetail.parse(await ok(owner.client.request("GET", path)));
    if (detail.view.type !== "delegation") throw new Error("Expected one exact change");
    expect(detail.quorum?.required).toBe(1);
    expect((await f.eve.request("GET", path)).status).toBe(404);
    expect((await decideAs(f, owner.client, call.approvalId, "approved")).status).toBe(200);
    const rule = pair.rules.find(
      (r) => r.permission === "bot.delegate_create" && r.subjectId === pair.agentId,
    );
    if (!rule) throw new Error("Missing the actor's separate create rule");
    const { targetId } = detail.view.review;
    const count = async () =>
      (
        await f.su.query(
          `select
   (select count(*)::int from app.agents where id=$1::uuid) bots,
   (select count(*)::int from app.audit_events where metadata->>'targetId'=$1::text and action='delegation.apply' and result='success') effects,
   (select count(*)::int from app.stream_events where payload->>'agentId'=$1::text and type='cell.config.changed') notices`,
          [targetId],
        )
      ).rows[0];
    expect(await count()).toEqual({ bots: 0, effects: 0, notices: 0 });
    const withdraw = () => f.victor.request("DELETE", `/api/v1/permission-rules/${rule.id}`);
    const consume = () =>
      f.sam.request("POST", `${path}/decision`, {
        outcome: "approved",
        scope: "once",
        actionHash: detail.actionHash,
      });
    const [a, b] = await orderedDelegationCalls(f, "policy", org ? [consume, withdraw] : [withdraw, consume]);
    const [vote, removed] = org ? [a, b] : [b, a];
    expect(removed.status).toBe(200);
    expect(org ? [200] : [403, 404, 409]).toContain(vote.status);
    const n = Number(org);
    expect(await count()).toEqual({ bots: n, effects: n, notices: n });
    expect((await consume()).status).toBeGreaterThanOrEqual(400);
    expect(await count()).toEqual({ bots: n, effects: n, notices: n });
  },
  120000,
);

it.each(["edit", "handoff"])(
  "rechecks the selected message under the source lock with %s first",
  async (first) => {
    const f = setup();
    if (!handoffSource) {
      handoffSource = await privateTransferSource(f);
      await readyTeam(f);
    }
    const source = handoffSource;
    const [excerpt] = (await transferChoices(f, source.source)).excerpts;
    if (!excerpt) throw new Error("Expected a readable source message");
    const draft = {
      ...source.draft({ kind: "handoff", agentId: f.keeperId }),
      text: excerpt.text,
      excerpts: [{ id: excerpt.id, revision: excerpt.revision }],
    };
    const { confirm } = await reviewTransfer(f, draft);
    const path = `${transferApi}/confirm`;
    const deliver = () => f.sam.request("POST", path, confirm);
    const edit = () =>
      f.sam.request("PATCH", `/api/v1/messages/${source.id}`, {
        body: `Updated milestone ${randomUUID().slice(-8)}.`,
      });
    expect((await f.eve.request("POST", path, confirm)).status).toBe(404);
    const handoff = first === "handoff";
    const [a, b] = await orderedDelegationCalls(
      f,
      { message: source.id },
      handoff ? [deliver, edit] : [edit, deliver],
    );
    const [posted, edited] = handoff ? [a, b] : [b, a];
    expect(edited.status).toBe(200);
    expect(posted.status).toBe(handoff ? 200 : 409);
    const row = (
      await f.su.query(
        "select destination_id,message_id,consumed_at from app.transfer_receipts where id=$1",
        [confirm.receiptId],
      )
    ).rows[0];
    if (handoff) {
      const sent = TransferResult.parse(posted.body);
      expect(row.destination_id).toBe(sent.conversationId);
      expect((await f.su.query("select body from app.messages where id=$1", [row.message_id])).rows).toEqual([
        { body: draft.text },
      ]);
      expect(
        (await f.eve.request("GET", `/api/v1/conversations/${sent.conversationId}/messages`)).status,
      ).toBe(404);
    } else expect(row).toEqual({ destination_id: null, message_id: null, consumed_at: null });
    const again = await deliver();
    expect([404, 409]).toContain(again.status);
    const receipts = await f.su.query(
      "select id from app.transfer_origins where organization_id=$1 and conversation_id=$2",
      [f.orgA, row.destination_id],
    );
    expect(receipts.rowCount).toBe(Number(handoff));
  },
  120000,
);
let handoffSource: Awaited<ReturnType<typeof privateTransferSource>> | undefined;

it("a demotion committed before a protected confirmation invalidates the direct prerequisite", async () => {
  const f = setup();
  const { agentId } = await ownDelegationBot(f, f.luis);
  await ok(f.victor.request("PATCH", `/api/v1/members/${f.luisId}/role`, { role: "admin" }));
  const route = "/api/v1/delegations";
  const selection = { operation: "create", unitId: null };
  const pair = DelegationMandate.parse(
    await ok(
      f.luis.request("POST", route, {
        agentId,
        selection,
        fields: ["name"],
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
      }),
    ),
  );
  await grantDelegation(f, f.luisId, agentId, null);
  const list = async () =>
    DelegationMandates.parse(await ok(f.victor.request("GET", `${route}/review`))).items.find(
      (item) => item.id === pair.id,
    );
  const review = await list();
  if (!review?.permissionsReady) throw new Error("The direct administrator grant was not ready");
  const proof = await privateChange(
    f.victor,
    await privateAction(
      "delegation.confirm",
      pair.id,
      review.revision,
      delegationConfirmationChoices(review),
    ),
  );
  const confirm = () =>
    f.victor.request(
      "POST",
      `${route}/${pair.id}/confirm`,
      { revision: review.revision, commitment: review.commitment },
      proof,
    );
  const demote = () => f.victor.request("PATCH", `/api/v1/members/${f.luisId}/role`, { role: "standard" });
  const [role, result] = await orderedDelegationCalls(f, "policy", [demote, confirm]);
  expect(role.status).toBe(200);
  expect([403, 404, 409]).toContain(result.status);
  expect((await list())?.status).not.toBe("active");
  expect((await confirm()).status).toBeGreaterThanOrEqual(400);
}, 120000);
