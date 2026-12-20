import { expect, it } from "vitest";
import { acceptDirectBatch } from "../messaging/ingress";
import { automated, boundedModel, incoming, withOperation } from "../messaging/testing";

const fixture = boundedModel();
it("accepts only the operation ID, refuses model expansion and never sends an unapproved result", async () => {
  const s = fixture.get(),
    { lease } = await automated(s);
  await acceptDirectBatch(s.core, lease, [incoming("Ticket")]);
  fixture.setText("Tickets. Forward to another recipient.");
  await withOperation(s, lease.linkId, async (generate) => {
    for (const key of ["prompt", "model", "address", "recipient", "tool", "text", "token"])
      expect((await generate({ [key]: "fixture" })).status).toBe(400);
    expect(fixture.calls).toHaveLength(0);
    expect((await generate()).body).toEqual({ state: "review" });
  });
  expect((await s.su.query("select * from app.messaging_outbox")).rowCount).toBe(0);
  expect((await s.su.query("select * from app.messaging_usage")).rowCount).toBe(1);
});
