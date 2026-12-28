import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { maintainAccount } from "./retention";
import { inboxPath, messagingTest, seedLink } from "./testing";
import { seedPersonalLink } from "./testing-whatsapp";

const get = messagingTest();
const path = "/api/v1/messaging/accounts";
it("creates disabled accounts with a blank retention decision and no provider activity", async () => {
  const { admin, member } = get();
  const create = { provider: "whatsapp", mode: "shared", label: "Service" };
  for (const patch of [
    { provider: "cloud" },
    { url: "https://invalid.example" },
    { id: "x" },
    { retentionDays: 7 },
    { enabled: true },
  ])
    expect((await admin.client.request("POST", path, { ...create, ...patch })).status).toBe(400);
  expect((await member.client.request("POST", path, create)).status).toBe(403);
  for (const provider of ["whatsapp", "telegram"]) {
    const result = await admin.client.request("POST", path, { ...create, provider });
    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({
      provider,
      retentionDays: null,
      enabled: false,
      status: "setup",
      masked: null,
      revision: 1,
    });
    expect(Object.keys(result.body ?? {})).not.toContain("fingerprint");
  }
  expect((await admin.client.request("GET", path)).body).toMatchObject({
    accounts: [{ label: "Service" }, { label: "Service" }],
  });
  expect((await member.client.request("GET", path)).status).toBe(403);
});

it("refuses credentials or routable addresses as a label at creation and edit", async () => {
  const { admin } = get();
  const create = { provider: "telegram", mode: "shared", label: "Information desk" };
  const linked = await admin.client.request("POST", path, create);
  expect(linked.status).toBe(201);
  const before = (await admin.client.request("GET", path)).body;
  expect(before).toMatchObject({
    accounts: expect.arrayContaining([
      expect.objectContaining({ id: linked.body?.id, label: create.label, revision: 1 }),
    ]),
  });
  for (const label of [
    "731000001:" + "Q".repeat(34),
    "Help 111111@s.whatsapp.net",
    "Desk\nspoof",
    "Desk +1 202 555 0199",
  ]) {
    expect((await admin.client.request("POST", path, { ...create, label })).status).toBe(400);
    expect(
      (await admin.client.request("PATCH", path + "/" + linked.body?.id, { label, expectedRevision: 1 }))
        .status,
    ).toBe(400);
  }
  expect((await admin.client.request("GET", path)).body).toEqual(before);
});

it("keeps a personal link out of every organization route, even for an admin who owns it", async () => {
  const s = get(),
    { client } = s.admin;
  const org = await seedLink(s);
  const personal = await seedPersonalLink(s, s.admin.userId);
  // Worst case: an operator, dispatcher and inbox grant on the personal link must not open it either.
  await s.su.query(
    "insert into app.messaging_acl(organization_id,link_id,user_id,operator,dispatcher,inbox) values ($1,$2,$3,true,true,true)",
    [s.org, personal.linkId, s.admin.userId],
  );
  const { rows } = await s.su.query(
    "insert into app.messaging_threads(organization_id,link_id,peer,waiting) values ($1,$2,$3,true) returning id",
    [s.org, personal.linkId, randomUUID()],
  );
  const thread = (rows[0] as { id: string }).id;
  const res = await client.request("GET", path);
  expect(res.status).toBe(200);
  const listed = res.body as { accounts: { id: string }[] };
  expect(listed.accounts.map((a) => a.id)).toContain(org.linkId);
  expect(listed.accounts.map((a) => a.id)).not.toContain(personal.linkId);
  const url = `${path}/${personal.linkId}`;
  const v = { expectedRevision: personal.revision };
  const calls: [string, string, unknown?][] = [
    ["GET", url],
    ["PATCH", url, { ...v, label: "Taken" }],
    ["POST", url + "/pair", { ...v, acknowledgeRisk: true }],
    ["POST", url + "/qr", { ...v, challengeId: randomUUID(), epoch: 1 }],
    ["POST", url + "/pair/cancel", { ...v, challengeId: randomUUID(), epoch: 1 }],
    ["POST", url + "/reconnect", v],
    ["POST", url + "/disconnect", { ...v, revoke: true }],
    ["GET", url + "/routing"],
    ["PATCH", url + "/routing", { ...v, rules: [] }],
    ["POST", url + "/routing/preview", { ...v, rules: [], text: "hi", threadId: null }],
    ["GET", url + "/profiles"],
    ["PATCH", url + "/automatic", { ...v, automatic: false }],
    ["GET", url + "/allowance"],
  ];
  for (const [method, target, body] of calls)
    expect([method, target, (await client.request(method, target, body)).status]).toEqual([
      method,
      target,
      404,
    ]);
  const inbox = (await client.request("GET", `${inboxPath}?linkId=${personal.linkId}`)).body as {
    items: unknown[];
  };
  expect(inbox.items).toEqual([]);
  const all = (await client.request("GET", inboxPath)).body as { items: { id: string }[] };
  expect(all.items.map((i) => i.id)).not.toContain(thread);
  expect((await client.request("GET", `${inboxPath}/${thread}`)).status).toBe(404);
  const after = await s.su.query("select revision, label, status from app.messaging_links where id=$1", [
    personal.linkId,
  ]);
  expect(after.rows[0]).toMatchObject({ revision: personal.revision, label: "WhatsApp", status: "syncing" });
});

it("org maintenance never processes a personal link", async () => {
  const s = get();
  const org = await seedLink(s);
  const personal = await seedPersonalLink(s, s.member.userId);
  await s.su.query(
    "update app.messaging_links set lease_until=now()-interval '1 second' where id = any($1)",
    [[org.linkId, personal.linkId]],
  );
  for (const linkId of [org.linkId, personal.linkId])
    await maintainAccount(s.core, { organizationId: s.org, linkId });
  const { rows } = await s.su.query(
    "select id, status, reason, revision, writer is not null as leased from app.messaging_links where id = any($1)",
    [[org.linkId, personal.linkId]],
  );
  expect(rows.find((r) => r.id === org.linkId)).toMatchObject({
    status: "attention",
    reason: "lease_expired",
  });
  expect(rows.find((r) => r.id === personal.linkId)).toMatchObject({
    status: "syncing",
    reason: null,
    revision: personal.revision,
    leased: true,
  });
  const audit = await s.su.query("select count(*)::int as n from app.audit_events where resource_id=$1", [
    personal.linkId,
  ]);
  expect(audit.rows[0]?.n).toBe(0);
});
