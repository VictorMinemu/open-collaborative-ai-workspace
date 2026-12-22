import { afterAll, beforeAll, expect, it } from "vitest";
import {
  authorize,
  type ConnectorsStack,
  callback,
  ok,
  registerConnector,
  startConnectorsStack,
} from "../../testing-connectors";
import { accessTokenFor, connectionAad, credentialReference } from "./credentials";

let s: ConnectorsStack, id: string;
beforeAll(async () => {
  s = await startConnectorsStack();
  const server = await ok(
    s.victor.request("POST", "/api/v1/mcp-servers", {
      name: "Ledger",
      transport: "streamable-http",
      url: s.fakeBase + "/keyed/mcp",
      authMode: "per_member_secret",
      memberHeaderName: "X-Api-Key",
    }),
  );
  id = server.id;
}, 240000);
afterAll(async () => {
  await s?.stop();
});
const path = (accountId?: string) =>
  "/api/v1/connectors/" + id + "/accounts" + (accountId ? "/" + accountId : "");
const add = (label: string) => s.sam.request("POST", path(), { label, secret: "fake-key-" + label });
const key = (connectionId?: string) => ({
  organizationId: s.orgA,
  userId: s.samId,
  serverId: id,
  ...(connectionId ? { connectionId } : {}),
});

it("seals each account against its row and selects the named credential independently of the default", async () => {
  const main = (await ok(add("Main"))).account;
  const work = (await ok(add("Work"))).account;
  expect(main.isDefault).toBe(true);
  expect(work.isDefault).toBe(false);
  const reference = (connectionId?: string) =>
    s.stack.built.core.db.withTenant({ organizationId: s.orgA, userId: s.samId }, (tx) =>
      credentialReference(tx, key(connectionId)),
    );
  expect(await reference()).toEqual({ id: main.id, serverId: id, status: "connected", kind: "member" });
  expect(await reference(work.id)).toEqual({
    id: work.id,
    serverId: id,
    status: "connected",
    kind: "member",
  });
  expect(await accessTokenFor(s.stack.built.core, key())).toMatchObject({
    ok: true,
    headerValue: "fake-key-Main",
  });
  expect(await accessTokenFor(s.stack.built.core, key(work.id))).toMatchObject({
    ok: true,
    headerValue: "fake-key-Work",
  });
  const [row] = (await s.su.query("select * from app.connector_accounts where id=$1", [work.id])).rows;
  expect(row).toMatchObject({
    custody: "member",
    audience_kind: "owner",
    owner_user_id: s.samId,
    aad_form: 2,
  });
  const core = s.stack.built.core;
  await expect(
    core.db.withTenant({ organizationId: s.orgA, userId: s.samId }, (tx) =>
      core.secrets.revealSealed(tx, row.secret_id, connectionAad(s.orgA, s.samId, id, main.id)),
    ),
  ).rejects.toThrow();
  expect(JSON.stringify(work)).not.toContain("fake-key");
  expect((await add("wOrk")).body).toMatchObject({ error: { code: "account_label_taken" } });
  for (const person of [s.alex, s.victor, s.eve]) {
    expect((await person.request("PATCH", path(main.id), { label: "Changed" })).status).toBe(404);
    expect((await person.request("DELETE", path(main.id))).status).toBe(404);
  }
  expect(
    (await ok(s.sam.request("PATCH", path(work.id), { label: "Café", isDefault: true }))).account.isDefault,
  ).toBe(true);
  expect(await accessTokenFor(core, key())).toMatchObject({ ok: true, headerValue: "fake-key-Work" });
  expect((await ok(s.sam.request("DELETE", path(work.id)))).defaultAccountId).toBe(main.id);
  expect(await reference(work.id)).toBeNull();
  expect(await reference()).toMatchObject({ id: main.id });
  expect(await accessTokenFor(core, key(work.id))).toMatchObject({ ok: false, reason: "not_connected" });
  expect(await accessTokenFor(core, key())).toMatchObject({ ok: true, headerValue: "fake-key-Main" });
});
it("serializes the last available place across concurrent adds", async () => {
  const results = await Promise.all(["Two", "Three", "Four", "Five", "Six"].map(add));
  expect(results.filter((r) => r.status === 200)).toHaveLength(4);
  expect(results.find((r) => r.status !== 200)?.body).toMatchObject({
    error: { code: "connector_account_cap" },
  });
  const rows = (
    await s.su.query(
      "select is_default from app.connector_accounts where server_id=$1 and custody='member' and owner_user_id=$2",
      [id, s.samId],
    )
  ).rows;
  expect(rows).toHaveLength(5);
  expect(rows.filter((r) => r.is_default)).toHaveLength(1);
});
it("round trips a second OAuth label through the session-bound callback", async () => {
  const server = await registerConnector(s);
  for (const label of ["Business", "Personal"]) {
    const { authorizeUrl } = await ok(
      s.sam.request("POST", "/api/v1/connectors/" + server.id + "/accounts", { label }),
    );
    const location = await authorize(s, authorizeUrl);
    await callback(s, location, s.sam);
  }
  const rows = (
    await s.su.query(
      "select label,is_default from app.connector_accounts where server_id=$1 and custody='member' order by label",
      [server.id],
    )
  ).rows;
  expect(rows).toEqual([
    { label: "Business", is_default: true },
    { label: "Personal", is_default: false },
  ]);
});

it("opens a migrated credential with the original AAD and binds a replacement to its exact account", async () => {
  const { account } = await ok(
    s.alex.request("POST", path(), { label: "Legacy", secret: "fake-key-original" }),
  );
  const [row] = (
    await s.su.query(
      "select owner_user_id,secret_id,custody,aad_form from app.connector_accounts where id=$1",
      [account.id],
    )
  ).rows;
  expect(row).toMatchObject({ custody: "member", owner_user_id: s.alexId, aad_form: 2 });
  const tenant = { organizationId: s.orgA, userId: row.owner_user_id };
  const core = s.stack.built.core;
  const legacy = connectionAad(s.orgA, row.owner_user_id, id);
  const current = connectionAad(s.orgA, row.owner_user_id, id, account.id);
  await core.db.withTenant(tenant, async (tx) => {
    const bundle = await core.secrets.revealSealed(tx, row.secret_id, current);
    if (!bundle) throw new Error("Missing sealed credential");
    await core.secrets.replaceSealed(tx, row.secret_id, bundle, legacy);
  });
  await s.su.query("update app.connector_connections set aad_form=1 where id=$1", [account.id]);
  const target = { ...tenant, serverId: id, connectionId: account.id };
  expect(await accessTokenFor(core, target)).toMatchObject({ ok: true, headerValue: "fake-key-original" });
  // The account model reads the same form-1 seal by account id: nothing was re-encrypted (07.40 D-05).
  expect(
    (await s.su.query("select aad_form from app.connector_accounts where id=$1", [account.id])).rows[0],
  ).toEqual({ aad_form: 1 });
  const byAccount = {
    principal: "account" as const,
    accountId: account.id,
    custody: "member" as const,
    organizationId: s.orgA,
    serverId: id,
    actingUserId: s.alexId,
  };
  expect(await accessTokenFor(core, byAccount)).toMatchObject({ ok: true, headerValue: "fake-key-original" });
  await ok(s.alex.request("POST", path(account.id) + "/reconnect", { secret: "fake-key-replacement" }));
  expect(
    (await s.su.query("select aad_form,secret_id from app.connector_accounts where id=$1", [account.id]))
      .rows,
  ).toEqual([{ aad_form: 2, secret_id: row.secret_id }]);
  expect(await accessTokenFor(core, target)).toMatchObject({ ok: true, headerValue: "fake-key-replacement" });
  await expect(
    core.db.withTenant(tenant, (tx) => core.secrets.revealSealed(tx, row.secret_id, legacy)),
  ).rejects.toThrow();
});
