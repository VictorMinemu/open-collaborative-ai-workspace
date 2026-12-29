import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { lockLease } from "./leases";
import { PairingFrames } from "./qr";
import { messagingTest, seedLink } from "./testing";

const get = messagingTest();
it("burns a rotated frame once for its authenticated session and forgets stale challenges", async () => {
  const s = get(),
    lease = await seedLink(s);
  const frames = new PairingFrames();
  const actor = { userId: s.admin.userId, sessionId: randomUUID() };
  const l = await s.core.db.withTenant(lease, (tx) => lockLease(tx, lease));
  const challenge = frames.begin(l, actor);
  const query = { ...challenge, expectedRevision: l.revision, after: 0 };
  frames.publish(lease, "inert-a");
  frames.publish(lease, "inert-b");
  expect(frames.consume(l, { ...actor, sessionId: randomUUID() }, query)).toBeNull();
  expect(frames.consume({ ...l, epoch: 2 }, actor, query)).toBeNull();
  expect(frames.consume(l, actor, query)?.frame).toBe(2);
  expect(frames.consume(l, actor, query)).toBeNull();
  frames.publish(lease, "inert-c");
  frames.cancel(lease.linkId);
  expect(frames.consume(l, actor, query)).toBeNull();
});
it("keeps each code as long as WhatsApp takes it: the first about a minute, the next ones 20 seconds", async () => {
  const s = get(),
    lease = await seedLink(s);
  const frames = new PairingFrames();
  const actor = { userId: s.admin.userId, sessionId: randomUUID() };
  const l = await s.core.db.withTenant(lease, (tx) => lockLease(tx, lease));
  const query = { ...frames.begin(l, actor), expectedRevision: l.revision };
  const life = (value: string, after: number) => {
    const at = Date.now();
    frames.publish(lease, value);
    return Date.parse(frames.consume(l, actor, { ...query, after })?.expiresAt ?? "") - at;
  };
  const first = life("inert-a", 0);
  expect(first).toBeGreaterThan(50_000);
  expect(first).toBeLessThanOrEqual(61_000);
  expect(life("inert-b", 1)).toBeLessThanOrEqual(21_000);
  frames.close();
});
it("refuses the production worker and reveals no pairing data without the opted-in broker", async () => {
  const s = get();
  const lease = await seedLink(s);
  const r = await s.admin.client.request("POST", `/api/v1/messaging/accounts/${lease.linkId}/pair`, {
    expectedRevision: 1,
    acknowledgeRisk: true,
  });
  expect(r.status).toBe(503);
  expect(r.body).toMatchObject({ error: { code: "whatsapp_unavailable" } });
});
