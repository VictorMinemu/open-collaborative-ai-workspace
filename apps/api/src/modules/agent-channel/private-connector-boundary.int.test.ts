import { expect, it } from "vitest";
import { finishFixtureTurns } from "../../testing";
import { fakeStats } from "../../testing-connectors";
import { useHelperApproval } from "../../testing-helper-approval";
import { deliverTaskTurn } from "../../testing-tasks";
import { markNeedsReconnect } from "../connectors";

const run = useHelperApproval();
it("keeps both connection refusals private and still helps the requester in an ordinary DM", () =>
  run(async ({ s, core, server, call, parent }) => {
    const { p, launch } = await parent();
    const h = await launch("Verify account");
    const cards = async () =>
      (
        await s.su.query(
          `select c.message_id,c.title from app.message_cards c join app.messages m on c.message_id=m.id where m.conversation_id=$1 and c.kind='generic' order by m.id`,
          [s.samDm],
        )
      ).rows;
    const before = await cards();
    const count = (await fakeStats(s)).mcpCalls;
    await markNeedsReconnect(core, {
      organizationId: s.orgA,
      userId: s.samId,
      serverId: server.id,
      code: "invalid_grant",
    });
    expect((await call(h, null)).body).toMatchObject({ error: { code: "needs_reconnect" } });
    expect(await cards()).toEqual(before);
    expect((await s.sam.request("DELETE", `/api/v1/connectors/${server.id}/connection`)).status).toBe(204);
    expect((await call(h, null)).body).toMatchObject({ error: { code: "not_connected" } });
    expect(await cards()).toEqual(before);
    expect((await fakeStats(s)).mcpCalls).toBe(count);
    expect((await s.sam.request("POST", `${p.url}/stop`, {})).status).toBe(200);
    // End the original parent prompt before posting a separate, ordinary DM.
    await finishFixtureTurns(s.stack, s.su, s.samDm, s.scoutId);
    const turn = await deliverTaskTurn(s, { who: s.sam, conversationId: s.samDm, handle: null });
    const ordinary = await s.cell("/connectors/call", {
      agentId: s.scoutId,
      eventId: turn.eventId,
      connector: server.safeName,
      tool: "list_records",
      arguments: {},
    });
    expect(ordinary.body).toMatchObject({ error: { code: "not_connected" } });
    expect(await cards()).toEqual([
      ...before,
      expect.objectContaining({ title: "Connect your Issue tracker account" }),
    ]);
  }));
