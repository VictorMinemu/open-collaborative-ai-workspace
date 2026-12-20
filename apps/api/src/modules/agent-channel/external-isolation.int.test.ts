import { expect, it } from "vitest";
import { acceptDirectBatch } from "../messaging/ingress";
import {
  automated,
  boundedModel,
  cellRequest,
  incoming,
  reservation,
  withOperation,
} from "../messaging/testing";

const fixture = boundedModel();
it("never grants an internal turn and settles a late completion without staging after an offline refusal", async () => {
  const s = fixture.get(),
    { lease } = await automated(s);
  await acceptDirectBatch(s.core, lease, [incoming("Ticket")]);
  const g = await reservation(s, lease.linkId);
  const turn = { eventId: g.event_id, agentId: g.agent_id };
  for (const [path, extra] of [
    ["/search", { query: "ticket" }],
    ["/search/recall", { query: "tickets" }],
    ["/search/memory", { query: "tickets" }],
    ["/web/search", { queries: ["ticket"] }],
    ["/research/start", { question: "Ticket?" }],
  ] as const) {
    expect([403, 404, 409]).toContain((await cellRequest(s, path, { ...turn, ...extra })).status);
  }
  fixture.pause(async () => {
    await acceptDirectBatch(s.core, lease, [incoming("BAJA", Date.now(), { source: "offline" })]);
  });
  await withOperation(s, lease.linkId, async (generate) => {
    expect((await generate()).body?.state).toBe("stopped");
  });
  expect((await s.su.query("select * from app.messaging_usage")).rowCount).toBe(1);
  expect((await s.su.query("select * from app.messaging_outbox")).rowCount).toBe(0);
  expect((await s.su.query("select * from app.agent_turns where event_id=$1", [g.event_id])).rowCount).toBe(
    0,
  );
});
