import { randomUUID } from "node:crypto";
import { PRIVATE_CONFIRMATION_HEADER, type PrivateAction, type VaultItem } from "@ocw/contracts";
import { expect, it } from "vitest";
import { keysFixture } from "../../testing-keys";
import { ok } from "../../testing-tool-approvals";

const setup = keysFixture();
const url = "/api/v1/keychain";
const data = {
  name: "Fixture",
  kind: "api_key",
  scope: "personal",
  allowedHosts: ["api.example.test"],
  value: randomUUID(),
};

it("rejects missing proof before sealing a personal key or a unit key", async () => {
  const { sam, victor, su, orgA } = setup();
  for (const [client, scope] of [
    [sam, "personal"],
    [victor, "unit"],
  ] as const)
    expect((await client.request("POST", url, { ...data, scope })).status).toBe(403);
  expect((await su.query("select id from app.vault_items where organization_id=$1", [orgA])).rowCount).toBe(
    0,
  );
});
it("requires a new confirmation for every effective change and rejects stale concurrent writes", async () => {
  const { sam, eve, su, keeperId, orgA, samId } = setup();
  const { vaultCreateAction, vaultUpdateAction, vaultAgentsAction } = await import("@ocw/contracts");
  const proof = async (action: PrivateAction) => {
    const { proof } = await ok(
      sam.request("POST", "/api/v1/me/private-actions", {
        action,
        currentPassword: "yet-another-long-password",
      }),
    );
    return { headers: { [PRIVATE_CONFIRMATION_HEADER]: String(proof) } };
  };
  const options = await proof(await vaultCreateAction(data));
  expect((await eve.request("POST", url, data, options)).status).toBe(403);
  expect((await sam.request("POST", url, { ...data, name: "Different" }, options)).status).toBe(403);
  const item = (await ok(sam.request("POST", url, data, options), 201)) as VaultItem;
  expect(item.revision).toBe(1);
  expect((await sam.request("POST", url, data, options)).status).toBe(403);
  const path = `${url}/${item.id}`;
  const patch = { expectedRevision: 1, allowedPathPrefix: "/reports/" };
  const confirmations = await Promise.all([
    proof(await vaultUpdateAction(item.id, 1, patch)),
    proof(await vaultUpdateAction(item.id, 1, patch)),
  ]);
  const race = await Promise.all(confirmations.map((opt) => sam.request("PATCH", path, patch, opt)));
  expect(race.map((r) => r.status).sort()).toEqual([200, 409]);
  const edit = async (revision: number, changes: Record<string, unknown>) => {
    const body = { ...changes, expectedRevision: revision };
    const issued = await proof(await vaultUpdateAction(item.id, revision, body));
    return ok(sam.request("PATCH", path, body, issued));
  };
  expect((await edit(2, { allowedPathPrefix: null })).revision).toBe(3);
  const rotated = await edit(3, { secret: { kind: "api_key", value: randomUUID() } });
  expect(rotated.revision).toBe(4);
  const agentIds = [keeperId];
  const agents = await proof(await vaultAgentsAction(item.id, 4, agentIds));
  const grant = await ok(sam.request("PUT", `${path}/agents`, { expectedRevision: 4, agentIds }, agents));
  expect(grant.revision).toBe(5);
  expect(grant.agentIds).toEqual(agentIds);
  const revoked = await ok(sam.request("PUT", `${path}/agents`, { expectedRevision: 5, agentIds: [] }));
  expect(revoked.revision).toBe(6);
  expect(revoked.agentIds).toEqual([]);
  await su.query(
    "insert into app.key_use_events(organization_id,user_id,vault_item_id,revision,request_id,agent_id,result) values ($1,$2,$3,6,$4,$5,'expired')",
    [orgA, samId, item.id, randomUUID(), keeperId],
  );
  await ok(sam.request("DELETE", path));
  expect(
    (await su.query("select revision from app.key_use_events where vault_item_id=$1", [item.id])).rows,
  ).toEqual([{ revision: 6 }]);
  expect((await sam.request("GET", path)).status).toBe(404);
});
