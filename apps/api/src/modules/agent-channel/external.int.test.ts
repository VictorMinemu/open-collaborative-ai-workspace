import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { acceptDirectBatch } from "../messaging/ingress";
import {
  automated,
  cellRequest,
  claimRequest,
  incoming,
  messagingTest,
  openCell,
  testCellToken,
} from "../messaging/testing";

const get = messagingTest({ env: { OCW_CELL_TOKEN: testCellToken } });
it("binds the sole operation to the subscribed cell, and fences replay and stop", async () => {
  const s = get(),
    { lease } = await automated(s);
  await acceptDirectBatch(s.core, lease, [incoming("Ticket")]);
  const cell = await openCell(s);
  const path = "/external/claim",
    body = await claimRequest(s, lease.linkId, cell.connectionId);
  const claim = (patch: Record<string, unknown> = {}) => cellRequest(s, path, { ...body, ...patch });
  try {
    expect((await s.admin.client.request("POST", "/agent-channel/v1" + path, body)).status).toBe(401);
    expect((await claim({ version: 2 })).status).toBe(400);
    expect((await claim({ recipient: randomUUID() })).status).toBe(400);
    expect((await claim({ connectionId: randomUUID() })).status).toBe(403);
    expect((await claim({ agentId: randomUUID() })).status).toBe(404);
    const pair = await Promise.all([claim(), claim()]);
    expect(pair[0]?.body).toMatchObject({ state: "claimed", operationId: expect.any(String) });
    expect(pair[1]?.body).toEqual(pair[0]?.body);
    const other = await openCell(s);
    try {
      expect((await claim({ connectionId: other.connectionId })).body).toEqual({ state: "busy" });
    } finally {
      await other.close();
    }
    await acceptDirectBatch(s.core, lease, [incoming("BAJA")]);
    expect((await claim()).body).toEqual({ state: "stopped" });
  } finally {
    await cell.close();
  }
  expect((await claim()).status).toBe(403);
});
