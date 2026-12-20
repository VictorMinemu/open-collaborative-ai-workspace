import { expect, it } from "vitest";
import { acceptDirectBatch } from "./ingress";
import { automated, boundedModel, incoming, reservation, withOperation } from "./testing";

const fixture = boundedModel();
it("consumes a grant once and records external usage without any member charge", async () => {
  const s = fixture.get(),
    { lease } = await automated(s);
  await acceptDirectBatch(s.core, lease, [incoming("Ticket")]);
  await withOperation(s, lease.linkId, async (generate) => {
    const states = await Promise.all([generate(), generate()]);
    expect(states.map((r) => r.body?.state)).toContain("queued");
    expect((await generate()).body?.state).toBe("finished");
  });
  expect(fixture.calls).toHaveLength(1);
  expect((await s.su.query("select micro_eur from app.messaging_usage")).rows).toEqual([{ micro_eur: "4" }]);
  expect((await s.su.query("select * from app.ai_usage_records")).rowCount).toBe(0);
});
it("leaves the liability held and never retries a lost provider response", async () => {
  const s = fixture.get(),
    { lease } = await automated(s);
  fixture.drop();
  await acceptDirectBatch(s.core, lease, [incoming("Ticket")]);
  await withOperation(s, lease.linkId, async (generate) => {
    expect((await generate()).body?.state).toBe("unknown");
    expect((await generate()).body?.state).toBe("unknown");
  });
  expect(fixture.calls).toHaveLength(2);
  expect((await reservation(s, lease.linkId)).state).toBe("unknown");
  expect(
    (
      await s.su.query("select held from app.messaging_days where link_id=$1 and thread_id is null", [
        lease.linkId,
      ])
    ).rows[0]?.held,
  ).toBe("76");
});
