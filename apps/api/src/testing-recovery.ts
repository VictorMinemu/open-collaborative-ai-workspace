import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect } from "vitest";
import { markNeedsReconnect } from "./modules/connectors";
import {
  type ConnectorsStack,
  connectOAuth,
  connectOrgOAuth,
  ok,
  registerConnector,
  registerOrgConnector,
  startConnectorsStack,
} from "./testing-connectors";

/** Real local OAuth and breaker accounting. No network operation is replayed by recovery. */
export function useRecovery() {
  let s: ConnectorsStack;
  let agentId: string;
  beforeAll(async () => {
    s = await startConnectorsStack({ env: { OCW_CELL_TOKEN: `synthetic-${randomUUID()}` } });
    agentId = (
      await ok(
        s.victor.request("POST", "/api/v1/agents", {
          name: "Scout",
          username: "remedy",
          instructions: "Review",
          modelProvider: "mock",
          modelId: "mock-1",
        }),
      )
    ).id as string;
  }, 240000);
  afterAll(async () => {
    await s?.stop();
  });
  async function block(opts: { shared?: boolean; count?: number } = {}) {
    const core = s.stack.built.core;
    const { shared = false, count = 1 } = opts;
    const [user, userId] = shared ? ([s.victor, s.victorId] as const) : ([s.sam, s.samId] as const);
    const actor = { organizationId: s.orgA, userId };
    const server = await (shared ? registerOrgConnector : registerConnector)(s, {
      name: shared ? "Shared calendar" : "Books",
    });
    const serverId = server.id as string;
    const connect = async () =>
      expect((await (shared ? connectOrgOAuth : connectOAuth)(s, user, serverId)).status).toBe(302);
    await connect();
    const connectionId = String(
      (
        await s.su.query(
          // The failing account, by server and custody, from the account model (07.40, D-05).
          "select id from app.connector_accounts where server_id=$1 and custody=$2",
          [serverId, shared ? "org" : "member"],
        )
      ).rows[0].id,
    );
    await ok(
      s.victor.request("PATCH", `/api/v1/agents/${agentId}/capabilities`, {
        tools: [{ sourceKind: "mcp", sourceId: serverId, tool: `${server.safeName}__whoami` }],
      }),
    );
    const id = (
      await ok(
        user.request("POST", "/api/v1/automations", {
          agentId,
          name: "Review bookings",
          instructions: "Continue",
          trigger: { kind: "schedule", schedule: { cron: "0 9 * * 2", timeZone: "UTC" } },
          target: { kind: "dm" },
        }),
        201,
      )
    ).automation.id as string;
    const lost = shared
      ? { principal: "organization" as const, organizationId: s.orgA, actingUserId: userId, serverId }
      : { ...actor, serverId };
    await markNeedsReconnect(core, { ...lost, code: "invalid_grant" });
    const failure = shared
      ? ({ cause: "managed_connection_lost", connectionKind: "organization" } as const)
      : ({ cause: "connection_lost", connectionKind: "member" } as const);
    let runId = "";
    for (let i = 0; i < count; i++) {
      runId = (await ok(user.request("POST", `/api/v1/automations/${id}/run`), 202)).runId as string;
      await core.jobs.drain("automation.fire", { max: 1 });
      const { agent_event_id: eventId } = (
        await s.su.query("select agent_event_id from app.automation_runs where id=$1", [runId])
      ).rows[0];
      expect(eventId).toBeTruthy();
      await core.db.withTenant(actor, async (tx) => {
        expect(
          await core.automationFailures?.record(
            tx,
            { kind: "run", agentId, eventId },
            { ...failure, serverId, connectionId },
          ),
        ).toBe(true);
        expect(await core.automationFailures?.settle(tx, runId)).toBe(true);
      });
    }
    const noticeId = String(
      (
        await s.su.query("select id from app.notices where source_ref_id=$1 and kind=$2", [
          runId,
          count === 3 ? "automation.paused" : "automation.run_failed",
        ])
      ).rows[0].id,
    );
    const lookup = () => user.request("GET", `/api/v1/notices/${noticeId}/recovery`);
    return {
      s,
      core,
      user,
      userId,
      actor,
      serverId,
      agentId,
      id,
      connectionId,
      noticeId,
      connect,
      lookup,
      detail: `/api/v1/me/notices/${noticeId}`,
      resume: () => user.request("POST", `/api/v1/automations/${id}/resume`),
    };
  }
  return { block };
}
