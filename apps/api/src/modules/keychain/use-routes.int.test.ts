import { randomUUID } from "node:crypto";
import { KeyUses, keyUseAction } from "@ocw/contracts";
import { expect, it } from "vitest";
import { keyOwnerPassword, keyUseFixture } from "../../testing-key-use";
import { keysFixture } from "../../testing-keys";
import { privateProof } from "../../testing-vault";
import { prepareKeyUse } from "./key-use";

const setup = keysFixture();
const path = "/api/v1/keychain/uses";
async function proposal() {
  const f = setup(),
    { core, tenant, input } = await keyUseFixture(f);
  const p = await core.db.withTenant(tenant, (tx) => prepareKeyUse(tx, core, input));
  if (p.kind !== "pending") throw new Error("Missing request");
  return {
    ...p,
    f,
    input,
    route: `${path}/${p.id}/decision`,
    body: { actionHash: p.actionHash, decision: "allow", scope: "once" },
  };
}
it("returns owner-only metadata without the arguments and demands one exact confirmation", async () => {
  const { id, f, route, body, actionHash } = await proposal();
  const result = await f.sam.request("GET", path);
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toContain("no-store");
  const parsed = KeyUses.parse(result.body);
  expect(parsed.pending.find((p) => p.id === id)).toMatchObject({
    destination: { origin: "https://api.example.test", operation: "GET" },
    reusableScopes: [],
  });
  expect(JSON.stringify(parsed)).not.toContain("omitted");
  for (const other of [f.victor, f.marta, f.eve]) {
    expect(JSON.stringify((await other.request("GET", path)).body)).not.toContain(id);
    expect((await other.request("POST", route, body)).status).toBe(404);
  }
  expect(
    (await f.sam.request("GET", path, undefined, { headers: { authorization: "Bearer fixture-only" } }))
      .status,
  ).toBe(403);
  expect((await f.sam.request("GET", path, undefined, { noCookies: true })).status).toBe(401);
  expect((await f.sam.request("POST", route, body)).status).toBe(403);
  const proof = await privateProof(f.sam, keyOwnerPassword, await keyUseAction(id, 1, actionHash, "once"));
  expect((await f.sam.request("POST", route, { ...body, scope: "hour" }, proof)).status).toBe(409);
  const attempts = await Promise.all([1, 2].map(() => f.sam.request("POST", route, body, proof)));
  expect(attempts.map((r) => r.status).sort()).toEqual([200, 409]);
  const live = KeyUses.parse((await f.sam.request("GET", path)).body);
  const g = live.allowed.find((x) => x.id === id);
  expect(g?.scope).toBe("once");
  const revoke = `${path}/grants/${g?.grantId}/revoke`;
  expect((await f.victor.request("POST", revoke, {})).status).toBe(404);
  for (let i = 0; i < 2; i++) expect((await f.sam.request("POST", revoke, {})).status).toBe(200);
  const after = KeyUses.parse((await f.sam.request("GET", path)).body);
  expect(after.allowed.some((g) => g.id === id)).toBe(false);
  expect(after.history[0]?.result).toBe("revoked");
});
it("declines without a proof, expires closed requests and hides removed names", async () => {
  const { f, id, route, actionHash, input } = await proposal();
  expect((await f.sam.request("POST", route, { decision: "decline", actionHash })).status).toBe(200);
  expect((await f.sam.request("POST", route, { decision: "decline", actionHash })).status).toBe(409);
  const second = await proposal();
  await f.su.query("update app.key_use_requests set expires_at=now()-interval '1 second' where id=$1", [
    second.id,
  ]);
  expect((await f.sam.request("POST", second.route, second.body)).status).toBe(409);
  await f.sam.request("DELETE", `/api/v1/keychain/${input.vaultItemId}`);
  const list = KeyUses.parse((await f.sam.request("GET", path)).body);
  expect(list.pending.some((i) => [id, second.id].includes(i.id))).toBe(false);
  expect(list.history.some((e) => e.result === "declined" && e.item === null)).toBe(true);
  expect(list.history.some((e) => e.result === "expired")).toBe(true);
  expect((await f.sam.request("GET", `${path}?cursor=${randomUUID()}`)).status).toBe(404);
});
