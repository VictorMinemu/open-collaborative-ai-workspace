import { randomUUID } from "node:crypto";
import { miniAppToolRefused, sampleVisit } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { policyPath } from "../../testing-quorum";
import type { SandboxStack } from "../../testing-sandbox";
import { ok } from "../../testing-skills";
import { agentRelease, appTurn, miniAppAgentStack } from "./mini-app-fixtures";

let s: SandboxStack;
let rule: string;
beforeAll(async () => {
  s = await miniAppAgentStack();
  const created = await ok(
    s.victor.request("POST", policyPath, {
      scopeUnitId: null,
      toolPattern: "ocw_app_change",
      mode: "always",
      approverKind: "requester",
      quorum: {
        version: 1,
        groups: [{ seats: 2, selectors: [s.victorId, s.alexId].map((userId) => ({ kind: "user", userId })) }],
      },
    }),
    201,
  );
  rule = created.id;
});
afterAll(async () => s?.stop());

async function proposal() {
  const { scope } = await agentRelease(s);
  const { eventId } = await appTurn(s);
  const marker = "Depot " + randomUUID().slice(0, 8);
  const operation = {
    scope,
    call: { op: "ocw.db.create", alias: "visits", values: { ...sampleVisit, site: marker } },
  };
  const call = async (id: string) =>
    (await s.cell("/mini-apps/change", { ...operation, eventId: id, toolCallId: randomUUID() })).body;
  expect(await call(eventId)).toEqual(miniAppToolRefused("approval_required"));
  const { rows } = await s.su.query(
    `select ar.id,ar.status,ar.action_hash,ar.card_message_id,b.eligible_ids,b.requester_required
    from app.approval_requests ar join app.approval_review_bindings b on b.approval_id=ar.id where ar.event_id=$1`,
    [eventId],
  );
  expect(rows).toHaveLength(1);
  const row = rows[0];
  expect(row.eligible_ids.sort()).toEqual([s.alexId, s.victorId].sort());
  expect(row.requester_required).toBe(false);
  const card = await ok(s.sam.request("GET", "/api/v1/cards/" + row.card_message_id));
  expect(JSON.stringify(card)).not.toContain(marker);
  expect(card).toMatchObject({ title: "Review requested", fields: [] });
  const decide = (who: typeof s.sam, outcome = "approved") =>
    who.request("POST", "/api/v1/approvals/" + row.id + "/decision", {
      outcome,
      actionHash: row.action_hash,
    });
  const check = async () =>
    (
      await s.su.query(
        `select status,consumed_at,
    (select count(*)::int from app.mini_app_documents where app_id=$2) as created
    from app.approval_requests where id=$1`,
        [row.id, scope.appId],
      )
    ).rows[0];
  const reruns = async () =>
    (
      await s.su.query(
        `select payload from app.stream_events where stream_id=$1 and type='agent.card_action.v1'
    and payload->'cardAction'->>'messageId'=$2`,
        ["cell:" + s.orgA, row.card_message_id],
      )
    ).rows.map((r) => r.payload);
  return { call, check, decide, reruns, scope };
}

it("uses the two real review seats and one one-use claim, with no private values in the card", async () => {
  const p = await proposal();
  expect((await p.decide(s.sam)).status).not.toBe(200);
  await ok(p.decide(s.victor));
  expect(await p.check()).toMatchObject({ status: "pending", created: 0, consumed_at: null });
  expect(await p.reruns()).toEqual([]);
  await ok(p.decide(s.alex));
  expect(await p.check()).toMatchObject({ status: "approved", created: 0, consumed_at: null });
  const turns = await p.reruns();
  expect(turns).toHaveLength(1);
  const turn = turns[0];
  expect(await p.call(turn.eventId)).toMatchObject({ ok: true, receipt: { kind: "saved" } });
  expect(await p.call(turn.eventId)).toEqual(miniAppToolRefused("app_unavailable"));
  expect(await p.check()).toMatchObject({ status: "applied", created: 1, consumed_at: expect.anything() });
});

it("leaves an approved operation unused when the live roster or policy is replaced", async () => {
  const p = await proposal();
  await ok(p.decide(s.victor));
  await ok(p.decide(s.alex));
  const [turn] = await p.reruns();
  await ok(
    s.victor.request("PATCH", policyPath + "/" + rule, {
      expectedVersion: 1,
      quorum: { version: 1, groups: [{ seats: 1, selectors: [{ kind: "user", userId: s.victorId }] }] },
    }),
  );
  expect(await p.call(turn.eventId)).toMatchObject({ ok: false });
  expect(await p.check()).toMatchObject({ created: 0, consumed_at: null });
});
