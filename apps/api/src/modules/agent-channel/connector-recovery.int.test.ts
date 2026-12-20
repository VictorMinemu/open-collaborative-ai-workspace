import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type ConnectorsStack,
  connectOAuth,
  ok,
  registerConnector,
  startConnectorsStack,
} from "../../testing-connectors";
import { markNeedsReconnect } from "../connectors";

let s: ConnectorsStack;
const token = `test-background-${randomUUID()}`;
beforeAll(async () => {
  s = await startConnectorsStack({ env: { OCW_CELL_TOKEN: token } });
}, 240000);
afterAll(async () => {
  await s?.stop();
});
it("records the exact failed account before early and late refusals even if the bot still replies", async () => {
  const agentId = (
    await ok(
      s.victor.request("POST", "/api/v1/agents", {
        name: "Atlas",
        username: "atlas",
        instructions: "Test",
        modelProvider: "mock",
        modelId: "mock-1",
      }),
    )
  ).id as string;
  const server = await registerConnector(s, { name: "Private CRM" });
  const serverId = server.id as string;
  const connect = async () => expect((await connectOAuth(s, s.victor, serverId)).status).toBe(302);
  await connect();
  await ok(
    s.victor.request("PATCH", `/api/v1/agents/${agentId}/capabilities`, {
      tools: [{ sourceKind: "mcp", sourceId: serverId, tool: `${server.safeName}__whoami` }],
    }),
  );
  const created = await ok(
    s.victor.request("POST", "/api/v1/automations", {
      name: "Check CRM",
      agentId,
      instructions: "Verify",
      trigger: { kind: "schedule", schedule: { cron: "0 9 * * 2", timeZone: "UTC" } },
      target: { kind: "dm" },
    }),
    201,
  );
  const id = created.automation.id as string;
  const { core } = s.stack.built;
  const cell = async (path: string, body: unknown) =>
    await fetch(`${s.stack.baseUrl}/agent-channel/v1${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
  for (const mode of ["early", "late", "success"]) {
    if (mode !== "early") {
      s.fake.setScenario({});
      await connect();
    }
    const runId = (await ok(s.victor.request("POST", `/api/v1/automations/${id}/run`), 202)).runId as string;
    await core.jobs.drain("automation.fire", { max: 1 });
    const [event] = (
      await s.su.query(
        "select payload from app.stream_events where stream_id=$1 and type='agent.automation_run.v1' and payload->'automationRun'->>'runId'=$2",
        [`cell:${s.orgA}`, runId],
      )
    ).rows;
    const ev = event.payload;
    if (mode === "early")
      await markNeedsReconnect(core, {
        organizationId: s.orgA,
        userId: s.victorId,
        serverId,
        code: "invalid_grant",
      });
    if (mode === "late") s.fake.setScenario({ revoke_all: true });
    const call = () =>
      cell("/connectors/call", {
        eventId: ev.eventId,
        agentId,
        connector: server.safeName,
        tool: "whoami",
        arguments: {},
      });
    expect((await call()).status).toBe(mode === "success" ? 200 : 409);
    if (mode === "early") expect((await call()).status).toBe(409);
    expect(
      (
        await cell("/messages", {
          agentId,
          conversationId: ev.conversation.id,
          threadRootMessageId: null,
          inReplyToMessageId: ev.message.id,
          eventId: ev.eventId,
          text: "Here is a reply.",
          idempotencyKey: `evt:${ev.eventId}:answer`,
        })
      ).ok,
    ).toBe(true);
    const [run] = (
      await s.su.query(
        "select r.status,r.reason,a.consecutive_failures from app.automation_runs r join app.automations a on a.id=r.automation_id where r.id=$1",
        [runId],
      )
    ).rows;
    if (mode === "success") {
      expect(run).toMatchObject({ status: "answered", consecutive_failures: 0 });
      continue;
    }
    expect(run).toMatchObject({
      status: "failed",
      reason: "connection_lost",
      consecutive_failures: mode === "early" ? 1 : 2,
    });
    const failed = (
      await s.su.query(
        "select f.user_id,f.server_id from app.background_failures f join app.connector_connections c on c.id=f.connection_id and c.user_id=f.user_id where f.run_id=$1",
        [runId],
      )
    ).rows;
    expect(failed).toEqual([{ user_id: s.victorId, server_id: serverId }]);
  }
});
