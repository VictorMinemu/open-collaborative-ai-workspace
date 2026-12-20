import { afterAll, beforeAll, expect, it } from "vitest";
import {
  auditRows,
  type ConnectorsStack,
  connectOAuth,
  type Json,
  ok,
  registerConnector,
  startConnectorsStack,
} from "../../testing-connectors";

let s: ConnectorsStack, id: string, team: string, parent: string, safeName: string;
const admin = () => "/api/v1/mcp-servers/" + id;
const limit = () => ({ kind: "units", unitIds: [parent] });
const impact = (audience: unknown) =>
  admin() + "/audience/impact?audience=" + encodeURIComponent(JSON.stringify(audience));
const patch = (audience: unknown) => s.victor.request("PUT", admin() + "/audience", audience);
beforeAll(async () => {
  s = await startConnectorsStack();
  const server = await registerConnector(s, { name: "Restricted ledger" });
  id = server.id;
  safeName = server.safeName;
  const unit = (kind: string, name: string, parentId: string | null) =>
    ok(s.victor.request("POST", "/api/v1/units", { kind, name, parentId }));
  parent = (await unit("department", "Sales", null)).id;
  team = (await unit("team", "West", parent)).id;
  await s.su.query("update app.org_members set role='lead' where organization_id=$1 and user_id=$2", [
    s.orgA,
    s.samId,
  ]);
  await ok(s.victor.request("POST", "/api/v1/units/" + team + "/members", { userId: s.samId, role: "lead" }));
  for (const member of [s.sam, s.alex]) expect((await connectOAuth(s, member, id)).status).toBe(302);
}, 240000);
afterAll(async () => {
  await s?.stop();
});
const listing = async (who: ConnectorsStack["alex"]) =>
  (await ok(who.request("GET", "/api/v1/connectors"))).connectors.find((row: Json) => row.serverId === id);
it("only an administrator can choose an audience or require an account choice, always within their workspace", async () => {
  expect((await ok(s.victor.request("GET", admin()))).audience).toEqual({ kind: "everyone" });
  for (const [who, status] of [
    [s.sam, 403],
    [s.eve, 404],
  ] as const) {
    expect((await who.request("GET", impact(limit()))).status).toBe(status);
    expect((await who.request("PUT", admin() + "/audience", limit())).status).toBe(status);
    expect((await who.request("PATCH", admin(), { accountChoice: "ask" })).status).toBe(status);
  }
  expect((await patch({ kind: "units", unitIds: [] })).status).toBe(400);
  expect((await patch({ kind: "units", unitIds: [id] })).status).toBe(404);
  expect((await patch({ kind: "user", userId: id })).status).toBe(404);
  const updated = await ok(s.victor.request("PATCH", admin(), { accountChoice: "ask" }));
  expect(updated.accountChoice).toBe("ask");
  expect((await auditRows(s, s.orgA, ["mcp.server.updated"])).at(-1)?.metadata).toEqual({
    changed: ["accountChoice"],
    accountChoice: "ask",
  });
});
it("narrowing counts people, preserves credentials, includes descendants, and hides every catalog path", async () => {
  expect(await ok(s.victor.request("GET", impact(limit())))).toEqual({ losing: 1 });
  const current = await listing(s.alex);
  expect(current).toMatchObject({ usable: true, accountCount: 1 });
  const result = await ok(patch(limit()));
  expect(result.audience).toEqual({ kind: "units", units: [{ id: parent, name: "Sales" }] });
  expect(await listing(s.sam)).toMatchObject({ usable: true });
  expect(await listing(s.alex)).toMatchObject({
    usable: false,
    accountCount: 1,
    defaultAccountId: current.defaultAccountId,
  });
  expect(await listing(s.victor)).toBeUndefined();
  expect((await s.alex.request("POST", "/api/v1/connectors/" + id + "/connect")).status).toBe(404);
  expect(
    (await s.alex.request("POST", "/api/v1/connectors/" + id + "/accounts", { label: "Other" })).status,
  ).toBe(404);
  const list = await ok(s.alex.request("POST", "/api/v1/connectors/find", { query: "Re" }));
  expect(JSON.stringify(list)).not.toContain(id);
  expect(await ok(s.victor.request("GET", impact(limit())))).toEqual({ losing: 0 });
  expect((await auditRows(s, s.orgA, ["connector.audience_changed"])).at(-1)?.metadata).toMatchObject({
    serverId: id,
    losing: 1,
  });
  await ok(patch({ kind: "user", userId: s.alexId }));
  expect(await listing(s.alex)).toMatchObject({ usable: true, defaultAccountId: current.defaultAccountId });
  expect(await listing(s.sam)).toMatchObject({ usable: false });
  await ok(patch({ kind: "everyone" }));
  expect(await listing(s.sam)).toMatchObject({ usable: true, status: "connected" });
});
it("narrowing retains personal rules, deleting the server clears them even for another owner", async () => {
  const policy = await ok(
    s.sam.request("POST", "/api/v1/tool-approval-policies", {
      scope: "me",
      mode: "always",
      toolPattern: safeName + "__whoami",
    }),
    201,
  );
  const rules = async () =>
    (await s.su.query("select id from app.tool_approval_policies where id=$1", [policy.id])).rows;
  await ok(patch({ kind: "user", userId: s.alexId }));
  expect(await rules()).toHaveLength(1);
  await ok(s.victor.request("DELETE", admin() + "?clearConnections=true"));
  expect(await rules()).toHaveLength(0);
});
