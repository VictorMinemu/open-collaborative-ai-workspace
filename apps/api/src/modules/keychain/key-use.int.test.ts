import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { keyUseFixture } from "../../testing-key-use";
import { keysBarrier, keysFixture } from "../../testing-keys";
import { declineKeyUse, prepareKeyUse } from "./key-use";
import { keyHistory } from "./use-history";

const setup = keysFixture();
it("serializes competing proposals and decisions without publishing arguments", async () => {
  const f = setup(),
    { core, tenant, input } = await keyUseFixture(f);
  const prepare = () => core.db.withTenant(tenant, (tx) => prepareKeyUse(tx, core, input));
  const [left, right] = await Promise.all([prepare(), prepare()]);
  expect(left.kind).toBe("pending");
  if (left.kind !== "pending" || right.kind !== "pending") throw new Error("missing proposal");
  expect(left.id).toBe(right.id);
  expect(JSON.stringify(left)).not.toContain("omitted");
  const decline = () => core.db.withTenant(tenant, (tx) => declineKeyUse(tx, core, left.id, left.actionHash));
  const results = await Promise.allSettled([decline(), decline()]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(await prepare()).toMatchObject({ kind: "refused", reason: "key_use_declined" });
  const changed = await core.db.withTenant(tenant, (tx) =>
    prepareKeyUse(tx, core, { ...input, args: { ...input.args, url: "https://unapproved.example.test/" } }),
  );
  expect(changed.kind).toBe("refused");
});
it("does not let a peer, admin or a different tenant act as the owner", async () => {
  const f = setup(),
    { core, tenant, input } = await keyUseFixture(f);
  for (const actor of [
    { ...tenant, userId: f.martaId },
    { ...tenant, userId: f.victorId },
    { organizationId: f.orgB, userId: f.eveId },
    { ...tenant, userId: null },
  ]) {
    expect((await core.db.withTenant(actor, (tx) => prepareKeyUse(tx, core, input))).kind).toBe("refused");
  }
});
it("checks revision again after waiting and retains only a tombstone on deletion", async () => {
  const f = setup(),
    { core, tenant, input } = await keyUseFixture(f);
  const p = await core.db.withTenant(tenant, (tx) => prepareKeyUse(tx, core, input));
  if (p.kind !== "pending") throw new Error("missing proposal");
  const gate = keysBarrier();
  const writer = core.db.withTenant(tenant, async (tx) => {
    const { sql } = await import("drizzle-orm");
    await tx.execute(sql`select id from app.vault_items where id=${input.vaultItemId} for update`);
    await gate.pause();
    await tx.execute(sql`update app.vault_items set revision=revision+1 where id=${input.vaultItemId}`);
  });
  await gate.entered;
  const blocked = core.db.withTenant(tenant, (tx) => declineKeyUse(tx, core, p.id, p.actionHash));
  gate.release();
  await writer;
  await expect(blocked).rejects.toMatchObject({ statusCode: 409 });
  expect((await f.sam.request("DELETE", `/api/v1/keychain/${input.vaultItemId}`)).status).toBe(200);
  const first = await core.db.withTenant(tenant, (tx) => keyHistory(tx, undefined, 1));
  expect(first.history[0]?.item).toBeNull();
  expect(first.nextCursor).toBeTruthy();
  const next = await core.db.withTenant(tenant, (tx) => keyHistory(tx, first.nextCursor ?? undefined, 1));
  expect(next.history[0]?.id).not.toBe(first.history[0]?.id);
  await expect(core.db.withTenant(tenant, (tx) => keyHistory(tx, randomUUID(), 1))).rejects.toMatchObject({
    statusCode: 404,
  });
});
