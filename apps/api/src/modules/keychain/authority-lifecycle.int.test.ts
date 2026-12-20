import { randomUUID } from "node:crypto";
import { keyUseAction } from "@ocw/contracts";
import { expect, it } from "vitest";
import { keyOwnerPassword, keyUseFixture } from "../../testing-key-use";
import { keysTask } from "../../testing-keys";
import { confirmedVault, privateProof } from "../../testing-vault";
import { mcpFixture } from "../../testing-workspace-mcp";
import { prepareKeyUse } from "./key-use";
import { invalidateUseBindings } from "./revision";

const setup = mcpFixture();
async function issue(task = false) {
  const { f } = setup();
  const { core, tenant, input, turn } = await keyUseFixture(f);
  const taskId = task ? await keysTask(f, turn) : null;
  const pending = await core.db.withTenant(tenant, (tx) => prepareKeyUse(tx, core, input));
  if (pending.kind !== "pending") throw Error("Expected a fresh key request");
  const { id, actionHash } = pending;
  const proof = await privateProof(f.sam, keyOwnerPassword, await keyUseAction(id, 1, actionHash, "once"));
  expect(
    (
      await f.sam.request(
        "POST",
        `/api/v1/keychain/uses/${id}/decision`,
        { decision: "allow", actionHash, scope: "once" },
        proof,
      )
    ).status,
  ).toBe(200);
  const state = async () =>
    (
      await f.su.query(
        "select r.status,g.revoked_at is not null as retired,g.consumed_at is not null as used from app.key_use_requests r join app.key_use_grants g on g.request_id=r.id where r.id=$1",
        [id],
      )
    ).rows[0];
  expect(await state()).toEqual({ status: "granted", retired: false, used: false });
  return { id, taskId, turn, tenant, core, input, state };
}
const retired = { status: "revoked", retired: true, used: false };
it("invalidates a never-used return on task closure, turn stop and key replacement, preserving peers", async () => {
  const { f } = setup();
  const a = await issue(true),
    b = await issue(),
    c = await issue();
  await f.su.query(
    "update app.bot_tasks set status='stopped',outcome='stopped_by_person',finished_at=now() where id=$1",
    [a.taskId],
  );
  expect(await a.state()).toEqual(retired);
  await f.su.query("update app.agent_turns set stopped_at=now() where event_id=$1", [b.turn.eventId]);
  expect(await b.state()).toEqual(retired);
  expect((await c.state()).retired).toBe(false);
  const update = await confirmedVault(
    f.sam,
    keyOwnerPassword,
    "PATCH",
    `/api/v1/keychain/${c.input.vaultItemId}`,
    { expectedRevision: 1, secret: { kind: "api_key", value: randomUUID() } },
  );
  expect(update.status).toBe(200);
  expect(await c.state()).toEqual(retired);
});
it("ties device invalidation to a retired device, never a guessed identifier", async () => {
  const { f, ref, owner, open } = setup();
  const lease = await open();
  const generation = async () =>
    (await f.su.query("select mcp_generation from app.work_sessions where id=$1", [lease.sessionId])).rows[0]
      .mcp_generation;
  expect(await generation()).toBe(lease.generation);
  await f.stack.built.core.db.withTenant({ organizationId: f.orgA, userId: f.samId }, (tx) =>
    invalidateUseBindings(tx, { kind: "device", id: ref.deviceId }),
  );
  expect(await generation()).toBe(lease.generation);
  expect((await f.eve.request("DELETE", `/api/v1/devices/${ref.deviceId}`)).status).toBe(404);
  expect((await owner.client.request("DELETE", `/api/v1/devices/${ref.deviceId}`)).status).toBe(200);
  expect(await generation()).toBeNull();
});
it("cascades the private rows of a removed organization and preserves the other one", async () => {
  const { f } = setup();
  const fresh = await issue();
  // The synthetic org has active grants. Roll back the entire FK exercise so
  // the same running app also proves those original rights were unaffected.
  await f.su.query("begin");
  try {
    expect((await f.su.query("delete from auth.organization where id=$1", [f.orgA])).rowCount).toBe(1);
    for (const name of [
      "key_use_grants",
      "key_use_requests",
      "key_use_events",
      "agent_vault_grants",
      "vault_items",
    ]) {
      expect(
        (await f.su.query(`select 1 from app.${name} where organization_id=$1 limit 1`, [f.orgA])).rowCount,
      ).toBe(0);
    }
    expect((await f.su.query("select 1 from auth.organization where id=$1", [f.orgB])).rowCount).toBe(1);
  } finally {
    await f.su.query("rollback");
  }
  expect(await fresh.state()).toEqual({ status: "granted", retired: false, used: false });
});
it("retains evidence but withdraws key access and queued continuations on deletion", async () => {
  const { f } = setup(),
    grant = await issue();
  expect((await f.sam.request("DELETE", `/api/v1/agents/${f.keeperId}`)).status).toBe(403);
  expect((await grant.state()).retired).toBe(false);
  expect((await f.victor.request("DELETE", `/api/v1/agents/${f.keeperId}`)).status).toBe(200);
  expect(await grant.state()).toEqual(retired);
  expect(
    (
      await f.su.query("select id from app.key_use_events where request_id=$1 and result='revoked'", [
        grant.id,
      ])
    ).rowCount,
  ).toBe(1);
  expect(
    (await f.su.query("select agent_id from app.agent_vault_grants where agent_id=$1", [f.keeperId]))
      .rowCount,
  ).toBe(0);
});
