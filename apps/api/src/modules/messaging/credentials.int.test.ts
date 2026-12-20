import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { openRecord, putRecord } from "./credentials";
import { messagingTest, seedLink } from "./testing";

const get = messagingTest();
it("authenticates the provider, link, class, tenant, generation and opaque slot", async () => {
  const s = get();
  const lease = await seedLink(s, "telegram");
  const record = {
    ...lease,
    provider: "telegram" as const,
    generation: 1,
    kind: "token",
    handle: randomUUID(),
  };
  const value = randomUUID();
  const ref = await s.core.db.withTenant(lease, (tx) => putRecord(tx, s.core, record, value));
  const read = (binding: typeof record) =>
    s.core.db.withTenant(binding, (tx) => openRecord(tx, s.core, binding, ref));
  expect(await read(record)).toBe(value);
  for (const patch of [
    { linkId: randomUUID() },
    { organizationId: randomUUID() },
    { generation: 2 },
    { kind: "credentials" },
    { handle: randomUUID() },
  ])
    await expect(read({ ...record, ...patch })).rejects.toThrow();
  for (const table of ["secrets", "audit_events"])
    expect(JSON.stringify((await s.su.query(`select * from app.${table}`)).rows).includes(value)).toBe(false);
});
