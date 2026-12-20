import { expect, it } from "vitest";
import { messagingTest, publicScope, publish, seedLink } from "./testing";

const get = messagingTest();
it("exposes the server's held, spent and available units and refuses an empty schedule while active", async () => {
  const s = get(),
    lease = await seedLink(s);
  const { agentId } = await publish(s, lease.linkId);
  const path = `/api/v1/messaging/accounts/${lease.linkId}`;
  expect(
    (await s.admin.client.request("PATCH", path + "/automatic", { expectedRevision: 2, automatic: true }))
      .status,
  ).toBe(200);
  expect(
    (
      await s.admin.client.request("POST", path + "/profiles", {
        expectedRevision: 3,
        agentId,
        scope: { ...publicScope, windows: [] },
      })
    ).status,
  ).toBe(400);
  await s.su.query(
    "insert into app.messaging_days(organization_id,link_id,day,spent,held,admitted) values($1,$2,(now() at time zone 'UTC')::date,80,40,2)",
    [s.org, lease.linkId],
  );
  expect((await s.admin.client.request("GET", path + "/allowance")).body).toMatchObject({
    available: true,
    spent: 80,
    held: 40,
    remaining: 1880,
    remainingCount: 2,
    open: true,
  });
  expect((await s.member.client.request("GET", path + "/allowance")).status).toBe(403);
});
