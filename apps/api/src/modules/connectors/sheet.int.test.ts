import { afterAll, beforeAll, expect, it } from "vitest";
import {
  auditRows,
  type ConnectorsStack,
  connectOAuth,
  ok,
  registerConnector,
  startConnectorsStack,
} from "../../testing-connectors";
import { resolveFor } from "../tool-approval";

let s: ConnectorsStack, serverId: string, safeName: string, agentId: string;
const sheet = () => "/api/v1/connectors/" + serverId;
const policies = "/api/v1/tool-approval-policies";
beforeAll(async () => {
  s = await startConnectorsStack();
  const server = await registerConnector(s, { name: "Ledger" });
  serverId = server.id;
  safeName = server.safeName;
  expect((await connectOAuth(s, s.sam, serverId)).status).toBe(302);
  agentId = (
    await ok(
      s.victor.request("POST", "/api/v1/agents", {
        name: "Scout",
        username: "scout",
        instructions: "You are Scout.",
        modelProvider: "mock",
        modelId: "mock-1",
      }),
    )
  ).id;
}, 240000);
afterAll(async () => {
  await s?.stop();
});

it("shows only the member's accounts, tools, effective rules and notes, with no upstream details", async () => {
  const page = await ok(s.sam.request("GET", sheet()));
  expect(page.server).toMatchObject({
    id: serverId,
    name: "Ledger",
    mode: "per_member_oauth",
    accountChoice: "default",
  });
  expect(page.accounts).toHaveLength(1);
  expect(page.accounts[0]).toMatchObject({ isDefault: true, status: "connected" });
  expect(page.tools).toContainEqual(
    expect.objectContaining({ name: "whoami", readOnly: true, destructive: false }),
  );
  expect(page.notes).toBeNull();
  expect(page.modes).toContainEqual(
    expect.objectContaining({ tool: safeName + "__whoami", effective: "never", origin: { kind: "none" } }),
  );
  expect(JSON.stringify(page)).not.toMatch(
    /mcp-oauth|"(?:secretId|authorization|accessToken|refreshToken|clientId)":/i,
  );
  expect((await ok(s.victor.request("GET", sheet()))).accounts).toHaveLength(0);
  expect((await s.eve.request("GET", sheet())).status).toBe(404);
});

it("saves personal connector notes under version lock, rejecting secrets and overlong UTF-8", async () => {
  const notes = sheet() + "/notes";
  const put = (text: string, ifVersion = 0) => s.sam.request("PUT", notes, { text, ifVersion });
  expect((await put("ü".repeat(1025))).status).toBe(413);
  expect((await put("-----BEGIN PRIVATE KEY-----\nABC\n-----END PRIVATE KEY-----")).status).toBe(422);
  const text = "Always quote the customer's currency.";
  const writes = await Promise.all([put(text), put(text)]);
  expect(writes.map((w) => w.status).sort()).toEqual([200, 409]);
  expect(writes.find((w) => w.status === 409)?.body).toMatchObject({
    error: { details: { currentVersion: 1 } },
  });
  expect((await ok(s.sam.request("GET", sheet()))).notes).toEqual({ text, version: 1 });
  for (const person of [s.alex, s.victor])
    expect((await ok(person.request("GET", sheet()))).notes).toBeNull();
  expect((await s.eve.request("PUT", notes, { text, ifVersion: 0 })).status).toBe(404);
  expect(JSON.stringify(await auditRows(s, s.orgA, ["connector.notes_saved"]))).not.toContain(text);
});

it("personal rules restrict the requester only, admins see counts, and higher-level ties win", async () => {
  const toolPattern = safeName + "__whoami";
  const own = { scope: "me", toolPattern, mode: "always", approverKind: "requester" };
  const rule = await ok(s.sam.request("POST", policies, own), 201);
  const resolve = (userId: string) =>
    s.stack.built.core.db.withTenant({ organizationId: s.orgA, userId }, (tx) =>
      resolveFor(tx, { agentId, userId }, toolPattern),
    );
  expect(await resolve(s.samId)).toMatchObject({ mode: "always", scopeUserId: s.samId });
  expect(await resolve(s.victorId)).toBeNull();
  const page = await ok(s.sam.request("GET", sheet()));
  expect(page.modes).toContainEqual(
    expect.objectContaining({ tool: toolPattern, origin: { kind: "user" }, personal: "always" }),
  );
  const admin = await ok(s.victor.request("GET", policies + "?scope=org"));
  expect(admin.personalRuleCounts[toolPattern]).toBe(1);
  expect(admin.policies).toHaveLength(0);
  expect(JSON.stringify(admin)).not.toContain(rule.id);
  for (const person of [s.alex, s.victor, s.eve]) {
    expect(
      (await person.request("PATCH", policies + "/" + rule.id, { expectedVersion: 1, mode: "when_tainted" }))
        .status,
    ).toBe(404);
  }
  for (const patch of [{ mode: "never" }, { approverKind: "admins" }]) {
    expect(
      (await s.sam.request("PATCH", policies + "/" + rule.id, { expectedVersion: 1, ...patch })).status,
    ).toBe(400);
    expect((await s.sam.request("POST", policies, { ...own, ...patch })).status).toBe(400);
  }
  const company = await ok(
    s.victor.request("POST", policies, {
      scopeUnitId: null,
      toolPattern,
      mode: "always",
      approverKind: "admins",
    }),
    201,
  );
  expect(await resolve(s.samId)).toMatchObject({ policyId: company.id, approverKind: "admins" });
  expect((await ok(s.sam.request("GET", policies + "?scope=me"))).policies).toHaveLength(1);
  const changed = await ok(
    s.sam.request("PATCH", policies + "/" + rule.id, { expectedVersion: 1, mode: "when_tainted" }),
  );
  expect(changed.version).toBe(2);
  await ok(s.sam.request("DELETE", policies + "/" + rule.id + "?expectedVersion=2"), 204);
  expect(JSON.stringify(await auditRows(s, s.orgA, ["tool_approval.personal_rule_set"]))).not.toContain(
    toolPattern,
  );
});

it("bulk always covers only tools which change data, and denial preserves old credentials", async () => {
  const bulk = { serverId, mode: "always", filter: "changes_data" };
  const update = () => s.sam.request("POST", policies + "/me/bulk", bulk);
  expect((await ok(update())).changed).toBeGreaterThan(0);
  expect((await ok(update())).changed).toBe(0);
  const me = await ok(s.sam.request("GET", policies + "?scope=me"));
  expect(me.policies).toContainEqual(expect.objectContaining({ toolPattern: safeName + "__create_record" }));
  expect(me.policies).not.toContainEqual(expect.objectContaining({ toolPattern: safeName + "__whoami" }));
  await s.su.query(
    "insert into app.mcp_server_audiences(organization_id,server_id,kind,target_id,created_by) values($1,$2,'user',$3,$3)",
    [s.orgA, serverId, s.victorId],
  );
  expect((await s.alex.request("GET", sheet())).status).toBe(404);
  const kept = await ok(s.sam.request("GET", sheet()));
  expect(kept.usable).toBe(false);
  expect(kept.accounts).toHaveLength(1);
  expect(kept.tools).toEqual([]);
  expect((await update()).status).toBe(404);
});
