import { expect, it, vi } from "vitest";
import { addMember } from "../../testing-hr";
import { createPermissionService } from "../organization";
import { profileChoices } from "./profile-access";
import { messagingTest, publicScope, seedBot, seedLink } from "./testing";

const get = messagingTest();
it("authorizes a personal purpose only at the selected revision and refuses borrowed consent", async () => {
  const s = get();
  const lease = await seedLink(s);
  const agentId = await seedBot(s, s.member.userId);
  const path = `/api/v1/messaging/accounts/${lease.linkId}/profiles`;
  const request = await s.admin.client.request("POST", path, {
    expectedRevision: 1,
    agentId,
    scope: publicScope,
  });
  expect(request.status).toBe(201);
  expect(request.body).toMatchObject({ consent: "pending" });
  const list = "/api/v1/messaging/consents";
  expect((await s.admin.client.request("GET", list)).body).toEqual([]);
  const profiles = await s.member.client.request("GET", list);
  expect(profiles.body).toMatchObject([{ scope: publicScope }]);
  expect(JSON.stringify(profiles.body).includes("CANARY")).toBe(false);
  const url = `${list}/${request.body?.id}`;
  const body = { expectedRevision: request.body?.revision, decision: "approved" };
  expect((await s.admin.client.request("POST", url, body)).status).toBe(404);
  expect((await s.member.client.request("POST", url, body)).status).toBe(200);
  expect((await s.member.client.request("POST", url, { ...body, decision: "withdrawn" })).status).toBe(200);
  expect((await s.member.client.request("POST", url, body)).status).toBe(409);
});

it("checks bot choices against a single live permission snapshot and excludes HR and disabled bots", async () => {
  const s = get();
  const operator = s.admin.userId;
  const owner = await addMember(s.stack, s.admin.client, "Profile candidate");
  const personal = await seedBot(s, owner.userId);
  const visible = await seedBot(s),
    blocked = await seedBot(s),
    hr = await seedBot(s);
  await s.su.query("update app.agents set status='disabled' where id=$1", [blocked]);
  await s.su.query(
    "insert into app.hr_settings(organization_id,agent_id) values($1,$2) on conflict(organization_id) do update set agent_id=excluded.agent_id",
    [s.org, hr],
  );
  const perms = createPermissionService(s.core);
  const reads = vi.spyOn(perms, "usersDecider");
  const list = () =>
    s.core.db.withTenant({ organizationId: s.org, userId: operator }, (tx) =>
      profileChoices(tx, { core: s.core, perms }, operator),
    );
  const available = await list();
  expect(reads.mock.calls.length).toBe(1);
  expect(available.some((row) => row.id === visible)).toBe(true);
  expect(available.some((row) => row.id === hr || row.id === blocked)).toBe(false);
  expect(available.some((row) => row.personal && row.id === personal)).toBe(true);
  expect(available.every((row) => Object.keys(row).sort().join(",") === "id,name,personal")).toBe(true);
  await s.su.query(
    "insert into app.permission_rules(organization_id, subject_kind, subject_id, permission, effect) values($1,'user',$2,'bot.manage','deny')",
    [s.org, operator],
  );
  expect((await list()).some((row) => row.personal)).toBe(false);
  expect(reads.mock.calls.length).toBe(2);
  reads.mockRestore();
});
