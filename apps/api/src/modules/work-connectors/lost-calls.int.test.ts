import { CONNECTOR_BRIDGE_LIMITS, WorkConnectorCallsResponse } from "@ocw/contracts";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Core } from "../../core";
import type { TestClient } from "../../testing";
import { connectionRow, type Json, ok, registerConnector } from "../../testing-connectors";
import { eventually } from "../../testing-device";
import {
  type BridgeHost,
  type BridgeLease,
  bridgeToolName,
  callBridgeTool,
  connectBridgeAccount,
  connectorBridgeFixture,
  grantOf,
  openBridgeLink,
  startBridgePrompt,
} from "../../testing-work-connectors";
import type { VerifiedDeviceSocket } from "../device";
import { createDeviceConnectors } from "./device-calls";

/**
 * Phase 07.42-17 (ADR-0117 §3): what a process that stopped in the middle of a call leaves behind. The row still says
 * that the call waits or runs, and one that waits still holds its arguments. The next link of the same device closes it.
 */
const ARGS = '{"title":"Private canary"}';
const MINUTES = CONNECTOR_BRIDGE_LIMITS.deviceTimeoutMs / 60_000;

describe("over a device link", () => {
  const fixture = connectorBridgeFixture();
  let host: BridgeHost;
  const query = async (text: string, values: unknown[]): Promise<Json[]> =>
    (await fixture().s.su.query(text, values)).rows;

  beforeAll(async () => {
    host = await fixture().host();
  });

  /** A real call, put back to how it stood when its process stopped, `minutes` ago. */
  async function left(
    on: BridgeHost,
    state: "running" | "awaiting_approval",
    minutes: number,
    author: TestClient = fixture().ana,
    tool = fixture().tool(),
  ) {
    const { lease } = grantOf(await startBridgePrompt(fixture().s, on, author));
    expect(await callBridgeTool(on.device, lease, tool)).toMatchObject({ status: "ok" });
    const [row] = await query(
      `update app.work_connector_calls
          set state = $2, finished_at = null, arguments_canonical = $3, created_at = now() - make_interval(secs => $4)
        where prompt_id = $1 returning id`,
      [lease.promptId, state, state === "awaiting_approval" ? ARGS : null, minutes * 60],
    );
    return { lease, id: row?.id as string };
  }
  const rowOf = async (id: string) =>
    (await query("select * from app.work_connector_calls where id = $1", [id]))[0] as Json;
  const lastEvent = async ({ sessionId }: BridgeLease) =>
    (
      await query("select payload from app.stream_events where stream_id = $1 order by seq desc limit 1", [
        `ws:${sessionId}`,
      ])
    )[0]?.payload.event;

  it("closes that device's own old calls as unknown, without what they would have sent, and no other", async () => {
    const { s, ana, anaId, server, logicalTool } = fixture();
    const other = await fixture().host();
    const theirServer = await registerConnector(s, { name: "Their CRM" }, s.eve);
    await connectBridgeAccount(s, s.eve, theirServer.id);
    const theirHost = await fixture().host({}, s.eve, []);

    const waited = await left(host, "awaiting_approval", MINUTES + 1);
    const ran = await left(host, "running", MINUTES + 1);
    const kept = [
      // Another process may still finish it.
      await left(host, "awaiting_approval", MINUTES - 0.5),
      await left(host, "running", MINUTES - 0.5),
      await left(other, "awaiting_approval", MINUTES + 1),
      await left(theirHost, "awaiting_approval", MINUTES + 1, s.eve, bridgeToolName(theirServer)),
    ];
    const before = await Promise.all(kept.map(({ id }) => rowOf(id)));

    const next = await openBridgeLink(s, host.token, {}, []);
    try {
      for (const { lease, id } of [waited, ran]) {
        await eventually(async () => (await rowOf(id)).state === "unknown");
        expect(await rowOf(id)).toMatchObject({ arguments_canonical: null, refusal_code: null });
        expect((await rowOf(id)).finished_at).not.toBeNull();
        expect(await lastEvent(lease)).toMatchObject({
          type: "connector.call",
          callId: id,
          state: "unknown",
        });
        const { calls } = WorkConnectorCallsResponse.parse(
          await ok(
            ana.request(
              "GET",
              `/api/v1/work-sessions/${lease.sessionId}/connector-calls?promptId=${lease.promptId}`,
            ),
          ),
        );
        expect(calls).toMatchObject([{ state: "unknown", finishedAt: expect.any(String) }]);
      }
      expect(await Promise.all(kept.map(({ id }) => rowOf(id)))).toEqual(before);

      const account = (await connectionRow(s, anaId, server.id)) as Json;
      const audits = await query(
        "select * from app.audit_events where action = 'work_session.connector_call' and metadata->>'promptId' = $1 order by id",
        [waited.lease.promptId],
      );
      // The call that ran, then the one that was closed.
      expect(audits).toHaveLength(2);
      expect(audits.at(-1)).toMatchObject({
        user_id: anaId,
        device_id: host.deviceId,
        result: "error",
        metadata: {
          outcome: "unknown",
          code: "unknown",
          accountId: account.id,
          tool: logicalTool(),
          generation: waited.lease.generation,
        },
      });
      expect(JSON.stringify(audits)).not.toContain("Private canary");
    } finally {
      await next.device.close();
    }
  });
});

describe("the life of a link", () => {
  afterEach(() => void vi.useRealTimers());

  it("looks at its start, and once more when a call left at the start is old enough", async () => {
    vi.useFakeTimers();
    const closeLost = vi.fn(async () => {});
    const device = { organizationId: "org", deviceId: "device" } as VerifiedDeviceSocket;
    const open = () =>
      createDeviceConnectors({} as Core, {} as never, { mint: vi.fn(), call: vi.fn(), closeLost })(
        device,
        { connectorBridge: undefined } as never,
        () => true,
        () => {},
      );
    const relay = open();
    expect(closeLost.mock.calls).toEqual([[device]]);
    await vi.advanceTimersByTimeAsync(CONNECTOR_BRIDGE_LIMITS.deviceTimeoutMs);
    expect(closeLost).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(closeLost).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(CONNECTOR_BRIDGE_LIMITS.deviceTimeoutMs * 3);
    expect(closeLost).toHaveBeenCalledTimes(2);
    relay.close();

    closeLost.mockClear();
    open().close();
    await vi.advanceTimersByTimeAsync(CONNECTOR_BRIDGE_LIMITS.deviceTimeoutMs * 3);
    expect(closeLost).toHaveBeenCalledTimes(1);
  });
});
