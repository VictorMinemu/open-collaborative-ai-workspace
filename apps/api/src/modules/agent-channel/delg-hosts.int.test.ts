import { randomUUID } from "node:crypto";
import { Id } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { finishFixtureTurns, type TestClient } from "../../testing";
import {
  assertNoGlobalFetch,
  type ConnectorsStack,
  connectOAuth,
  fakeStats,
  ok,
  registerConnector,
  startConnectorsStack,
} from "../../testing-connectors";
import { CELL_TOKEN } from "../../testing-tool-approvals";

let s: ConnectorsStack;
let agentId: string, dm: string, connector: string;
const policy = "/api/v1/tool-approval-policies";
beforeAll(async () => {
  s = await startConnectorsStack({ env: { OCW_CELL_TOKEN: CELL_TOKEN } });
  agentId = Id.parse(
    (
      await ok(
        s.victor.request("POST", "/api/v1/agents", {
          name: "River",
          username: "river",
          instructions: "Answer local questions.",
          modelProvider: "mock",
          modelId: "mock-1",
        }),
      )
    ).id,
  );
  const server = await registerConnector(s, { name: "Local records" });
  connector = server.safeName;
  const toolPattern = `${connector}__whoami`;
  expect((await connectOAuth(s, s.victor, server.id)).status).toBe(302);
  expect((await connectOAuth(s, s.sam, server.id)).status).toBe(302);
  await ok(
    s.victor.request("PATCH", `/api/v1/agents/${agentId}/capabilities`, {
      tools: [{ sourceKind: "mcp", sourceId: server.id, tool: toolPattern }],
    }),
  );
  dm = Id.parse(
    (await ok(s.sam.request("POST", "/api/v1/dms", { participants: [{ kind: "agent", id: agentId }] }))).id,
  );
  await ok(s.sam.request("POST", policy, { scope: "me", mode: "always", toolPattern }), 201);
  await ok(
    s.victor.request("POST", policy, {
      scopeUnitId: null,
      toolPattern,
      mode: "always",
      approverKind: "requester",
      quorum: { version: 1, groups: [{ seats: 1, selectors: [{ kind: "user", userId: s.alexId }] }] },
    }),
    201,
  );
}, 180_000);
afterAll(async () => {
  try {
    if (s) assertNoGlobalFetch(s);
  } finally {
    await s?.stop();
  }
});

async function challenge() {
  await finishFixtureTurns(s.stack, s.su, dm);
  const message = await ok(
    s.sam.request("POST", `/api/v1/conversations/${dm}/messages`, { body: "Check the selected fixture." }),
  );
  const turn = async (messageId: string) => {
    const [r] = (
      await s.su.query<{ event_id: string }>(
        "select event_id from app.agent_turns where organization_id=$1 and agent_id=$2 and message_id=$3 order by created_at desc limit 1",
        [s.orgA, agentId, messageId],
      )
    ).rows;
    if (!r) throw new Error("No delivery for the approved action");
    return r.event_id;
  };
  const eventId = await turn(message.id);
  const args = { detail: randomUUID() };
  const post = async (event: string) => {
    const r = await fetch(`${s.stack.baseUrl}/agent-channel/v1/connectors/call`, {
      method: "POST",
      headers: { authorization: `Bearer ${CELL_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({
        agentId,
        eventId: event,
        connector,
        tool: "whoami",
        arguments: args,
        toolCallId: randomUUID(),
      }),
    });
    const body = (await r.json()) as { error?: { code: string } };
    return { status: r.status, code: body.error?.code };
  };
  const before = (await fakeStats(s)).mcpCalls;
  expect((await post(eventId)).code).toBe("approval_required");
  const [a] = (
    await s.su.query<{ id: string; action_hash: string; card_message_id: string }>(
      "select id,action_hash,card_message_id from app.approval_requests where event_id=$1 and kind='tool.call'",
      [eventId],
    )
  ).rows;
  if (!a) throw new Error("Missing review");
  const decide = (who: TestClient) =>
    who.request("POST", `/api/v1/approvals/${a.id}/decision`, {
      outcome: "approved",
      actionHash: a.action_hash,
    });
  const state = async () =>
    (await s.su.query("select status, consumed_at from app.approval_requests where id=$1", [a.id])).rows[0];
  expect((await decide(s.alex)).status).toBe(200);
  expect(await state()).toMatchObject({ status: "pending", consumed_at: null });
  expect((await post(eventId)).code).toBe("approval_pending");
  expect((await fakeStats(s)).mcpCalls).toBe(before);
  expect((await decide(s.sam)).status).toBe(200);
  const continuation = await turn(a.card_message_id);
  const counters = async () =>
    (
      await s.su.query(
        `select tool_calls,
      (select count(*)::int from app.agent_tool_calls where event_id=t.event_id and decision='allowed') effects,
      (select count(*)::int from app.audit_events where action='bot.tool_call' and metadata->>'eventId'=t.event_id::text) audits
    from app.agent_turns t where event_id=$1`,
        [continuation],
      )
    ).rows[0];
  return { id: a.id, before, invoke: () => post(continuation), state, counters };
}

it("requires both scoped approvals before a connector call and commits only one charge and one provider effect", async () => {
  const a = await challenge();
  expect((await a.invoke()).status).toBe(200);
  expect((await a.invoke()).status).not.toBe(200);
  expect((await fakeStats(s)).mcpCalls).toBe(a.before + 1);
  expect(await a.counters()).toMatchObject({ tool_calls: 1, effects: 1, audits: 2 });
  expect((await a.state()).status).toBe("applied");
});
it.each(["expired", "revoked"])(
  "rejects a previously approved but %s connector claim before opening an account",
  async (reason) => {
    const a = await challenge();
    if (reason === "expired")
      await s.su.query(
        "update app.approval_requests set expires_at=now()-interval '1 second',created_at=now()-interval '25 hours' where id=$1",
        [a.id],
      );
    else
      await s.su.query(
        "update app.org_members set deactivated_at=now() where organization_id=$1 and user_id=$2",
        [s.orgA, s.alexId],
      );
    expect((await a.invoke()).status).not.toBe(200);
    expect((await fakeStats(s)).mcpCalls).toBe(a.before);
    expect(await a.counters()).toMatchObject({ tool_calls: 0, effects: 0 });
    expect((await a.state()).consumed_at).toBeNull();
  },
);
