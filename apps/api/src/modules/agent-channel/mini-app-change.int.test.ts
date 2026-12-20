import { randomUUID } from "node:crypto";
import {
  AgentChannelMiniAppChangeResponse,
  inspectionExample,
  type MiniAppScope,
  miniAppToolRefused,
  sampleVisit,
} from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { policyPath } from "../../testing-quorum";
import type { SandboxStack } from "../../testing-sandbox";
import { ok } from "../../testing-skills";
import { seedDocument } from "../mini-apps/fixtures";
import { agentRelease, appTurn, miniAppAgentStack } from "./mini-app-fixtures";

let s: SandboxStack;
beforeAll(async () => {
  s = await miniAppAgentStack();
});
afterAll(async () => s?.stop());
const create = { op: "ocw.db.create", alias: "visits", values: sampleVisit };
async function change(
  eventId: string,
  scope: MiniAppScope,
  call: object = create,
  toolCallId = randomUUID(),
) {
  const result = await s.cell("/mini-apps/change", { scope, call, eventId, toolCallId });
  expect(result.status).toBe(200);
  return AgentChannelMiniAppChangeResponse.parse(result.body);
}
async function pending(eventId: string) {
  const rows = (
    await s.su.query(
      "select * from app.approval_requests where event_id=$1 and kind='tool.call' and status='pending'",
      [eventId],
    )
  ).rows;
  expect(rows).toHaveLength(1);
  return rows[0];
}
async function decide(eventId: string, outcome: "approved" | "denied" = "approved") {
  const pendingRow = await pending(eventId);
  await ok(
    s.sam.request("POST", "/api/v1/approvals/" + pendingRow.id + "/decision", {
      outcome,
      actionHash: pendingRow.action_hash,
    }),
  );
  const { rows } = await s.su.query(
    "select payload from app.stream_events where stream_id=$1 and type='agent.card_action.v1' and payload->'cardAction'->>'messageId'=$2 order by seq",
    ["cell:" + s.orgA, pendingRow.card_message_id],
  );
  expect(rows).toHaveLength(1);
  return { rerun: rows[0].payload, approvalId: pendingRow.id as string };
}
const count = async (scope: MiniAppScope) =>
  (await s.su.query("select count(*)::int n from app.mini_app_documents where app_id=$1", [scope.appId]))
    .rows[0].n;
const grant = async (id: string) =>
  (await s.su.query("select status,consumed_at from app.approval_requests where id=$1", [id])).rows[0];

it("uses the same row service and stable operation receipt and enforces the change budget", async () => {
  const { scope } = await agentRelease(s);
  const { eventId } = await appTurn(s);
  const id = randomUUID();
  const created = await change(eventId, scope, create, id);
  expect(created).toMatchObject({ ok: true, receipt: { kind: "saved", version: 1 } });
  expect(await change(eventId, scope, create, id)).toEqual(created);
  expect(await count(scope)).toBe(1);
  const replay = await change(
    eventId,
    scope,
    { ...create, values: { ...sampleVisit, site: "Different" } },
    id,
  );
  expect(replay.ok).toBe(false);
  let attempts = 0;
  for (let i = 0; i < 4; i++) {
    const result = await change(eventId, scope);
    if (result.ok) attempts++;
    else expect(result).toEqual(miniAppToolRefused("app_limit"));
  }
  expect(attempts).toBeLessThanOrEqual(2);
  expect(await count(scope)).toBe(1 + attempts);
  const logs = await s.su.query(
    "select actor_kind,agent_id,user_id,metadata from app.audit_events where resource_id=$1 and action='mini_app.row_create'",
    [scope.appId],
  );
  expect(logs.rows[0]).toMatchObject({ actor_kind: "agent", agent_id: s.scoutId, user_id: s.samId });
  expect(JSON.stringify(logs.rows)).not.toContain(sampleVisit.site);
});

it("consumes one fresh approval for the exact re-run, including after an untrusted read", async () => {
  await ok(
    s.victor.request("POST", policyPath, {
      scopeUnitId: null,
      toolPattern: "ocw_app_change",
      mode: "always",
      approverKind: "requester",
    }),
    201,
  );
  const { scope } = await agentRelease(s);
  const { eventId } = await appTurn(s);
  const read = await s.cell("/mini-apps/query", {
    eventId,
    scope,
    call: { op: "ocw.db.query", alias: "visits", query: {} },
  });
  expect(read.body).toMatchObject({ ok: true });
  expect(await change(eventId, scope)).toEqual(miniAppToolRefused("approval_required"));
  expect(await change(eventId, scope)).toEqual(miniAppToolRefused("approval_pending"));
  const card = await ok(s.sam.request("GET", "/api/v1/cards/" + (await pending(eventId)).card_message_id));
  expect(card.fields).toContainEqual(expect.objectContaining({ label: "Source", value: "Mini app" }));
  expect(JSON.stringify(card)).not.toContain(sampleVisit.site);
  const { rerun, approvalId } = await decide(eventId);
  expect(rerun.cardAction.grant.tool).toBe("ocw_app_change");
  expect(JSON.parse(rerun.cardAction.grant.arguments)).toEqual({ scope, call: create });
  expect(await count(scope)).toBe(0);
  const other = { ...create, values: { ...sampleVisit, site: "Altered" } };
  expect((await change(rerun.eventId, scope, other)).ok).toBe(false);
  expect((await grant(approvalId)).consumed_at).toBeNull();
  const both = await Promise.all([change(rerun.eventId, scope), change(rerun.eventId, scope)]);
  expect(both.filter((r) => r.ok)).toHaveLength(1);
  expect(await count(scope)).toBe(1);
  expect((await grant(approvalId)).status).toBe("applied");
  const { rows } = await s.su.query(
    "select decision,status,user_id from app.agent_tool_calls where approval_id=$1",
    [approvalId],
  );
  expect(rows).toEqual([{ decision: "allowed", status: "ok", user_id: s.samId }]);
});

it("does not spend a rejected or stale change, even when a fresh turn names the same row", async () => {
  const { scope } = await agentRelease(s);
  const id = await seedDocument(
    s,
    scope.appId,
    inspectionExample.manifest.collections[0]!.id,
    s.samId,
    sampleVisit,
  );
  const update = { op: "ocw.db.update", alias: "visits", id, version: 1, values: { priority: 5 }, unset: [] };
  const first = await appTurn(s);
  expect(await change(first.eventId, scope, update)).toEqual(miniAppToolRefused("approval_required"));
  const rejected = await decide(first.eventId, "denied");
  expect((await grant(rejected.approvalId)).status).toBe("denied");
  const next = await appTurn(s);
  const revised = { ...update, values: { priority: 6 } };
  expect(await change(next.eventId, scope, revised)).toEqual(miniAppToolRefused("approval_required"));
  const approved = await decide(next.eventId);
  await s.su.query("update app.mini_app_documents set version=2,updated_at=now() where id=$1", [id]);
  expect((await change(approved.rerun.eventId, scope, revised)).ok).toBe(false);
  expect((await grant(approved.approvalId)).consumed_at).toBeNull();
  const { rows } = await s.su.query("select body,version from app.mini_app_documents where id=$1", [id]);
  expect(rows[0]).toMatchObject({ body: { priority: 2 }, version: 2 });
});

it("keeps an earlier grant unused when its source was stopped or the audience grant was removed", async () => {
  for (const reason of ["stop", "revoke"]) {
    const { scope, grant: access } = await agentRelease(s);
    const { eventId } = await appTurn(s);
    expect(await change(eventId, scope)).toEqual(miniAppToolRefused("approval_required"));
    const approved = await decide(eventId);
    if (reason === "stop")
      await s.su.query("update app.agent_turns set stopped_at=now() where event_id=$1", [eventId]);
    else await s.su.query("delete from app.mini_app_grants where id=$1", [access]);
    expect((await change(approved.rerun.eventId, scope)).ok).toBe(false);
    expect((await grant(approved.approvalId)).consumed_at).toBeNull();
    expect(await count(scope)).toBe(0);
  }
});
