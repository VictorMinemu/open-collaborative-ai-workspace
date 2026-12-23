import { expect, it } from "vitest";
import {
  apiBot,
  fakeItemsDefinition,
  seedApiConnector,
  startApiConnectorsStack,
} from "../../testing-api-connectors";
import { CC_SECRET, fails, fakeStats, ok, PRE_REGISTERED_CC } from "../../testing-connectors";
import { createSharedAccountVersioned } from "./account-store";
import { grantApiClientCredentials } from "./api-oauth";
import { createApiConnectorServer, createApiConnectorVersion, pinAccountVersion } from "./api-versions";
import { storeConnection } from "./credentials";

it("legacy MCP credential routes cannot replace a pinned API credential or start a probe", async () => {
  const s = await startApiConnectorsStack();
  try {
    const { server, accountId } = await seedApiConnector(s, {
      owner: s.victorId,
      definition: fakeItemsDefinition(s.fakeRestBase),
    });
    const url = "/api/v1/connectors/" + server.id;
    const listed = await ok(s.victor.request("GET", "/api/v1/connectors"));
    expect((await ok(s.victor.request("GET", url))).server.api).toBe(true);
    expect(listed.connectors).toContainEqual(
      expect.objectContaining({
        serverId: server.id,
        api: true,
        secretHeaderName: null,
        secretHeaderPrefix: null,
      }),
    );
    for (const req of [
      () => s.victor.request("PUT", url + "/secret", { value: "new" }),
      () => s.victor.request("POST", url + "/accounts", { label: "new", secret: "new" }),
      () =>
        s.victor.request("POST", url + "/accounts", {
          label: "other",
          secret: "new",
          audience: { kind: "company" },
        }),
      () => s.victor.request("POST", url + "/accounts/" + accountId + "/reconnect", { secret: "new" }),
      () => s.victor.request("POST", url + "/probe"),
    ])
      await fails(req(), 409, "api_connector_managed");
    expect(s.fakeRest.stats().requests).toHaveLength(0);
    await ok(s.victor.request("DELETE", url + "/accounts/" + accountId));
  } finally {
    await s.stop();
  }
}, 30000);

it.each(["owner", "company"] as const)(
  "uses pinned %s client credentials and retries exactly once",
  async (audience) => {
    const s = await startApiConnectorsStack();
    try {
      const core = s.stack.built.core;
      const definition = fakeItemsDefinition(s.fakeBase + "/mcp-oauth/mcp", {
        kind: "oauth_company_app",
        flow: "client_credentials",
        tokenUrl: s.fakeBase + "/mcp-oauth/token",
        scopes: ["records:read"],
      });
      const bundle = await grantApiClientCredentials(core, definition, PRE_REGISTERED_CC + ":" + CC_SECRET);
      if (!bundle) throw Error("missing grant");
      const ctx = { organizationId: s.orgA, userId: s.victorId };
      const server = await core.db.withTenant(ctx, async (tx) => {
        const server = await createApiConnectorServer(tx, {
          name: definition.name,
          baseUrl: definition.baseUrl,
          authMode: "per_member_secret",
          createdBy: s.victorId,
        });
        const version = await createApiConnectorVersion(
          tx,
          {
            serverId: server.id,
            definition,
            origin: "editor",
            outsideContent: false,
            source: null,
            authorUserId: s.victorId,
            authorAgentId: null,
          },
          core,
        );
        const account =
          audience === "owner"
            ? await storeConnection(tx, core, {
                userId: s.victorId,
                serverId: server.id,
                bundle,
                apiVersionId: version.id,
              })
            : (
                await createSharedAccountVersioned(tx, core, {
                  serverId: server.id,
                  bundle,
                  method: "client_credentials",
                  checkedUrl: definition.baseUrl,
                  label: "Company",
                  createdBy: s.victorId,
                  audience: { kind: "company" },
                })
              ).account;
        await pinAccountVersion(tx, { accountId: account.id, versionId: version.id }, core);
        return server;
      });
      const bot = await apiBot(s, server, ["list_items"]);
      const read = async () => bot.call((await bot.turn()).eventId, "list_items", {});
      s.fakeRest.configure({ auth: { kind: "bearer", tokens: s.fake.issuedTokens().access } });
      const result = await ok(read());
      expect(result.isError).toBe(false);
      s.fakeRest.configure({ auth: { kind: "bearer", tokens: [] } });
      await read();
      expect((await fakeStats(s)).tokenRequests.client_credentials).toBe(2);
      expect(s.fakeRest.stats().requests).toHaveLength(3);
      expect(s.wellKnownRequests()).toBe(0);
      const surfaces = JSON.stringify([
        result,
        s.logs,
        (await s.su.query("select metadata from app.audit_events")).rows,
      ]);
      for (const hidden of [CC_SECRET, ...s.fake.issuedTokens().access])
        expect(surfaces.includes(hidden)).toBe(false);
    } finally {
      await s.stop();
    }
  },
  30000,
);
