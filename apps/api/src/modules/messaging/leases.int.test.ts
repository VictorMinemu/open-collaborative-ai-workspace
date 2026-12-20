import { randomUUID } from "node:crypto";
import { messagingLinks } from "@ocw/db";
import { expect, it } from "vitest";
import { bindIdentity } from "./fingerprint";
import { acquireLease, lockLease, lockLink } from "./leases";
import { messagingTest } from "./testing";

const get = messagingTest();
it("allows one writer, rejects duplicate ownership and never rebinds a different provider identity", async () => {
  const { core, org, admin } = get();
  const create = () =>
    core.db.withTenant({ organizationId: org }, async (tx) => {
      const [l] = await tx
        .insert(messagingLinks)
        .values({
          organizationId: org,
          provider: "telegram",
          mode: "public",
          label: "Service",
          createdBy: admin.userId,
        })
        .returning();
      if (!l) throw new Error("Missing link");
      return l.id;
    });
  const id = await create();
  const take = (id: string) =>
    core.db.withTenant({ organizationId: org }, async (tx) =>
      acquireLease(tx, await lockLink(tx, id), "syncing"),
    );
  const raced = await Promise.allSettled([take(id), take(id)]);
  expect(raced.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const first = raced.find((r) => r.status === "fulfilled")?.value;
  if (!first) throw new Error("No writer");
  await expect(
    core.db.withTenant(first, (tx) => lockLease(tx, { ...first, writer: randomUUID() })),
  ).rejects.toThrow();
  const bind = (lease: typeof first, identity: string) =>
    core.db.withTenant(lease, async (tx) => bindIdentity(tx, core, await lockLease(tx, lease), identity));
  expect(await bind(first, "12345678")).toBe(true);
  expect(await bind(await take(await create()), "12345678")).toBe(false);
  expect(await bind(first, "87654321")).toBe(false);
});
