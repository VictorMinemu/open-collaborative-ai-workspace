import { randomUUID } from "node:crypto";
import { McpSettings, MyPermissions } from "@ocw/contracts";
import { expect, it } from "vitest";
import { accessFixture, adminPath, identityAccess, setMcpAccess } from "../../testing-external-mcp";
import { ok } from "../../testing-tool-approvals";

const setup = accessFixture();
it("shows external MCP administration only to current workspace administrators with the resolved permission", async () => {
  const f = setup();
  const permissions = async (viewer: typeof f.victor) =>
    MyPermissions.parse(await ok(viewer.request("GET", "/api/v1/me/permissions")));
  for (const viewer of [f.sam, f.marta]) {
    expect(await permissions(viewer)).not.toHaveProperty("externalMcpAdmin");
  }
  for (const viewer of [f.victor, f.eve]) {
    expect(await permissions(viewer)).toMatchObject({
      externalMcpAdmin: true,
      permissions: expect.arrayContaining(["mcp.manage"]),
    });
  }
});

it("the installation starts closed to every organization, including administrators of registered outbound servers", async () => {
  const f = setup();
  for (const viewer of [f.sam, f.marta]) {
    expect((await viewer.request("GET", adminPath)).status).toBe(403);
    expect((await viewer.request("PUT", adminPath, identityAccess())).status).toBe(403);
  }
  const res = await f.victor.request("GET", adminPath);
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toContain("no-store");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  const settings = McpSettings.parse(res.body);
  expect(settings).toMatchObject({
    status: "configured",
    organizationId: f.orgA,
    generation: 1,
    clients: [
      { name: "Local editor", id: "desktop-1", enabled: false, revision: 0, scopes: [], resources: [] },
    ],
  });
  expect(JSON.stringify(settings)).not.toMatch(/linker|inspector|secretRef|authorization_code/i);
  expect((await f.victor.request("PUT", adminPath, identityAccess())).status).toBe(403);
  expect(
    (await f.victor.request("PUT", adminPath, { ...identityAccess(), organizationId: f.orgB })).status,
  ).toBe(400);
  expect((await setMcpAccess(f, { ...identityAccess(), clientId: "unreviewed" })).status).toBe(404);
  expect(
    (await setMcpAccess(f, { ...identityAccess(), resources: [{ kind: "agent", id: randomUUID() }] })).status,
  ).toBe(404);
});
it("checks one revision and exact target selection under lock, isolates tenants and disables existing access", async () => {
  const f = setup();
  const body = { ...identityAccess(), resources: [{ kind: "agent" as const, id: f.keeperId }] };
  const results = await Promise.all([setMcpAccess(f, body), setMcpAccess(f, body)]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  const get = async (viewer = f.victor) => McpSettings.parse(await ok(viewer.request("GET", adminPath)));
  expect(await get()).toMatchObject({ clients: [{ enabled: true, revision: 1, resources: body.resources }] });
  expect(await get(f.eve)).toMatchObject({
    organizationId: f.orgB,
    clients: [{ enabled: false, revision: 0, resources: [] }],
  });
  const result = await setMcpAccess(f, {
    ...body,
    expectedRevision: 1,
    enabled: false,
    scopes: [],
    resources: [],
  });
  expect(result.status).toBe(200);
  expect(await get()).toMatchObject({ clients: [{ enabled: false, revision: 2, resources: [] }] });
  expect((await f.victor.request("GET", "/api/v1/mcp-servers")).status).toBe(200);
});
