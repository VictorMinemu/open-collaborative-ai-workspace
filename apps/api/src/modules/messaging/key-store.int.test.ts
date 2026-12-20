import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { readKeys, writeKeys } from "./key-store";
import { messagingTest, seedLink } from "./testing";

const get = messagingTest();
it("commits an entire initial pre-key batch atomically and handles a lost acknowledgement", async () => {
  const s = get();
  const lease = await seedLink(s);
  // The worker compares this size to the installed provider's INITIAL_PREKEY_COUNT.
  const keys = Array.from({ length: 812 }, (_, i) => ({ kind: "pre-key", id: String(i + 1) }));
  const changes = keys.map((key, i) => ({ ...key, value: "fixture-" + i + "-".repeat(192) }));
  const batch = { operation: randomUUID(), revision: 1, changes };
  expect(await writeKeys(s.core, lease, batch)).toBe(1);
  expect(await writeKeys(s.core, lease, batch)).toBe(1);
  const sample = [0, 255, 811];
  const read = await readKeys(
    s.core,
    lease,
    keys.filter((_, i) => sample.includes(i)),
  );
  expect(sample.every((index, i) => read[i] === changes[index]?.value)).toBe(true);
  const { rows } = await s.su.query(
    "select count(*)::int as n from app.messaging_credentials where link_id=$1 and kind='pre-key'",
    [lease.linkId],
  );
  expect(rows[0]?.n).toBe(812);
}, 30000);

it("serializes ACK loss and null deletion, halts on revision gaps and stale leases", async () => {
  const s = get();
  const lease = await seedLink(s);
  const key = { kind: "lid-mapping", id: "opaque:fixture/1" };
  const op = { operation: randomUUID(), revision: 1, changes: [{ ...key, value: "binary" }] };
  const put = () => writeKeys(s.core, lease, op);
  expect(await Promise.all([put(), put()])).toEqual([1, 1]);
  expect(await readKeys(s.core, lease, [key])).toEqual(["binary"]);
  expect(
    await writeKeys(s.core, lease, {
      operation: randomUUID(),
      revision: 2,
      changes: [{ ...key, value: null }],
    }),
  ).toBe(2);
  expect(await readKeys(s.core, lease, [key])).toEqual([null]);
  await expect(writeKeys(s.core, lease, { ...op, operation: randomUUID(), revision: 4 })).rejects.toThrow();
  await expect(put()).rejects.toThrow();
  const { rows } = await s.su.query("select enabled,key_revision from app.messaging_links where id=$1", [
    lease.linkId,
  ]);
  expect(rows[0]).toEqual({ enabled: false, key_revision: 2 });
});
it("refuses substitution, corrupt seals and stale writer sessions", async () => {
  const s = get();
  const lease = await seedLink(s);
  const key = { kind: "creds", id: "self" };
  const op = { operation: randomUUID(), revision: 1, changes: [{ ...key, value: "bytes" }] };
  await expect(writeKeys(s.core, { ...lease, writer: randomUUID() }, op)).rejects.toThrow();
  await writeKeys(s.core, lease, op);
  await s.su.query(
    "update app.secrets set tag='AAAAAAAAAAAAAAAAAAAAAA==' where id in (select secret_id from app.messaging_credentials where link_id=$1)",
    [lease.linkId],
  );
  await expect(readKeys(s.core, lease, [key])).rejects.toThrow();
  await expect(writeKeys(s.core, lease, op)).rejects.toThrow();
});
