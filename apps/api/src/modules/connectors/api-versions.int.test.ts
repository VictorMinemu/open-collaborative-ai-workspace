import { randomUUID } from "node:crypto";
import type { ApiConnectorDefinition } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type ApiConnectorsStack,
  apiBot,
  fakeItemsDefinition,
  seedApiConnector,
  startApiConnectorsStack,
} from "../../testing-api-connectors";
import { fails } from "../../testing-connectors";
import {
  apiToolFingerprint,
  createApiConnectorVersion,
  pinAccountVersion,
  pinnedApiToolOf,
} from "./api-versions";

let s: ApiConnectorsStack;
let d: ApiConnectorDefinition;
beforeAll(async () => {
  s = await startApiConnectorsStack();
  d = fakeItemsDefinition(s.fakeRestBase);
});
afterAll(async () => s?.stop());
const owner = () => ({ organizationId: s.orgA, userId: s.victorId });
const seed = () => seedApiConnector(s, { owner: s.victorId, definition: d });
function reverse(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverse);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .reverse()
        .map(([k, v]) => [k, reverse(v)]),
    );
  return value;
}
it("canonical object order never creates a new version, even across simultaneous publications", async () => {
  const { version, publish } = await seed();
  expect(await publish(reverse(d) as ApiConnectorDefinition)).toMatchObject({
    id: version.id,
    definitionSha256: version.definitionSha256,
  });
  const next = { ...d, tools: d.tools.map((t) => ({ ...t, description: t.description + "." })) };
  const [a, b] = await Promise.all([publish(next), publish(next)]);
  expect(a.seq).toBe(2);
  expect(a.definitionSha256).not.toBe(version.definitionSha256);
  expect(b.id).toBe(a.id);
});
it("keeps the current server path on the latest publication after reusing a prior digest", async () => {
  const { server, publish } = await seed();
  const baseUrl = `${d.baseUrl}/next`;
  await publish({ ...d, baseUrl });
  await publish(d);
  const { rows } = await s.su.query("select url from app.mcp_servers where id=$1", [server.id]);
  expect(rows).toEqual([{ url: baseUrl }]);
});
it("rebuilds only the latest inventory and keeps a removed action on a pinned version", async () => {
  const { server, version, accountId, publish } = await seed();
  const next = await publish({ ...d, tools: d.tools.filter((t) => t.name !== "get_item") });
  const current = await s.su.query("select name from app.mcp_server_tools where server_id=$1", [server.id]);
  expect(current.rows.map((r) => r.name)).not.toContain("get_item");
  await s.stack.built.core.db.withTenant(owner(), async (tx) => {
    expect(await pinnedApiToolOf(tx, { accountId, toolName: "get_item" })).toMatchObject({
      versionId: version.id,
      sha256: version.definitionSha256,
      tool: { name: "get_item" },
    });
    expect(await apiToolFingerprint(tx, { serverId: server.id, toolName: "get_item" })).toBeNull();
    expect(await apiToolFingerprint(tx, { serverId: server.id, toolName: "create_item" })).toEqual({
      versionId: next.id,
      sha256: next.definitionSha256,
      method: "POST",
      pathTemplate: "/v1/items",
    });
  });
});
it("refuses invalid shapes, secrets, unsafe hosts and redirects to a different origin without writes", async () => {
  const { server } = await seed();
  const { core } = s.stack.built;
  const counts = async () =>
    (
      await s.su.query(
        "select (select count(*) from app.api_connector_versions) versions,(select count(*) from app.audit_events) audits",
      )
    ).rows;
  const before = await counts();
  const create = (definition: unknown) =>
    core.db.withTenant(owner(), (tx) =>
      createApiConnectorVersion(
        tx,
        {
          serverId: server.id,
          definition,
          authorUserId: s.victorId,
          authorAgentId: null,
          source: null,
          outsideContent: false,
          origin: "editor",
        },
        core,
      ),
    );
  await expect(create({ ...d, tools: [] })).rejects.toMatchObject({
    statusCode: 422,
    code: "api_definition_invalid",
    details: { issues: [{ path: "tools", code: expect.any(String) }] },
  });
  for (const [change, code] of [
    [{ name: "token: xyz" }, "secret"],
    [{ baseUrl: "https://127.0.0.1" }, "host_ip_literal"],
    [{ baseUrl: "https://other.example.com" }, "host_changed"],
  ] as const)
    await expect(create({ ...d, ...change })).rejects.toMatchObject({
      statusCode: 422,
      code: "api_definition_refused",
      details: { codes: expect.arrayContaining([code]) },
    });
  expect(await counts()).toEqual(before);
});
it("blocks mutable definitions and deletion of an active pin under the app role", async () => {
  const { version } = await seed();
  const { core } = s.stack.built;
  await expect(
    core.db.withTenant(owner(), (tx) =>
      tx.execute(sql`update app.api_connector_versions set definition='{}' where id=${version.id}`),
    ),
  ).rejects.toMatchObject({ cause: { code: "23514" } });
  await expect(
    core.db.withTenant(owner(), (tx) =>
      tx.execute(sql`delete from app.api_connector_versions where id=${version.id}`),
    ),
  ).rejects.toMatchObject({ cause: { code: "23514" } });
});
it("rejects another server's pin and records only identifiers for successful moves", async () => {
  const { accountId, server, version } = await seed();
  const { version: other } = await seed();
  const { core } = s.stack.built;
  const pin = (versionId: string) =>
    core.db.withTenant(owner(), (tx) => pinAccountVersion(tx, { accountId, versionId }, core));
  await expect(pin(other.id)).rejects.toMatchObject({ cause: { code: "23503" } });
  const audit = await s.su.query(
    "select metadata from app.audit_events where action='connector.api_version_pinned' and resource_id=$1",
    [accountId],
  );
  expect(audit.rows).toEqual([{ metadata: { accountId, serverId: server.id, versionId: version.id } }]);
});
it("cannot discover or pin a version across organizations", async () => {
  const { accountId, version, server } = await seed();
  const { core } = s.stack.built;
  const other = { organizationId: s.orgB, userId: s.eveId };
  await core.db.withTenant(other, async (tx) => {
    expect(await apiToolFingerprint(tx, { serverId: server.id, toolName: "list_items" })).toBeNull();
    expect(await pinnedApiToolOf(tx, { accountId, toolName: "list_items" })).toBeNull();
  });
  await expect(
    core.db.withTenant(other, (tx) => pinAccountVersion(tx, { accountId, versionId: version.id }, core)),
  ).rejects.toMatchObject({ statusCode: 404 });
});
it("keeps unpinned definitions immutable while a server can still cascade", async () => {
  const { server, publish } = await seed();
  const newest = await publish({ ...d, name: "Changed" });
  const { core } = s.stack.built;
  await expect(
    core.db.withTenant(owner(), (tx) =>
      tx.execute(sql`delete from app.api_connector_versions where id=${newest.id}`),
    ),
  ).rejects.toMatchObject({ cause: { code: "23514" } });
  await core.db.withTenant(owner(), (tx) =>
    tx.execute(sql`delete from app.mcp_servers where id=${server.id}`),
  );
  expect(
    (await s.su.query("select id from app.api_connector_versions where server_id=$1", [server.id])).rowCount,
  ).toBe(0);
});
it("rejects OAuth token and authorization URLs that fail the host policy", async () => {
  const auth = {
    kind: "oauth_company_app" as const,
    flow: "authorization_code" as const,
    scopes: [],
    authorizationUrl: s.fakeRestBase + "/allow",
    tokenUrl: s.fakeRestBase + "/token",
  };
  for (const endpoint of ["tokenUrl", "authorizationUrl"]) {
    for (const [url, code] of [
      ["http://third.example", "host_scheme"],
      ["https://127.0.0.1", "host_ip_literal"],
      ["https://localhost", "host_refused"],
    ] as const) {
      await expect(
        seedApiConnector(s, { owner: s.victorId, definition: { ...d, auth: { ...auth, [endpoint]: url } } }),
      ).rejects.toMatchObject({
        statusCode: 422,
        code: "api_definition_refused",
        details: { codes: expect.arrayContaining([code]) },
      });
    }
  }
});
it("a description edit invalidates a pending write even after a historical digest lookup", async () => {
  const { server, publish, version } = await seed();
  const bot = await apiBot(s, server, ["create_item"]);
  const asked = await fails(
    bot.call((await bot.turn()).eventId, "create_item", { name: "Draft" }, randomUUID()),
    409,
    "approval_required",
  );
  const id = asked.error.details.approval.id;
  const [row] = (await s.su.query("select action_hash from app.approval_requests where id=$1", [id])).rows;
  await publish({
    ...d,
    tools: d.tools.map((t) => (t.name === "create_item" ? { ...t, description: t.description + "!" } : t)),
  });
  expect((await publish(d)).id).toBe(version.id);
  await fails(
    s.victor.request("POST", `/api/v1/approvals/${id}/decision`, {
      outcome: "approved",
      actionHash: row.action_hash,
    }),
    409,
    "approval_action_changed",
  );
  expect(s.fakeRest.stats().requests.filter((r) => r.method === "POST")).toHaveLength(0);
});
