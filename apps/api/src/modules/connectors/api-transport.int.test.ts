import { mcpServerTools } from "@ocw/db";
import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import {
  apiBot,
  fakeItemsDefinition,
  seedApiConnector,
  startApiConnectorsStack,
} from "../../testing-api-connectors";
import { fails, ok } from "../../testing-connectors";
import { cellMcpServers } from "../mcp";
import { inventoryBinding } from "../tool-approval/adaptive-descriptor";

it("keeps API definitions out of MCP-only paths and deletes dependent rows together", async () => {
  const s = await startApiConnectorsStack();
  try {
    const core = s.stack.built.core;
    const ctx = { organizationId: s.orgA, userId: s.victorId };
    const { server } = await seedApiConnector(s, {
      owner: s.victorId,
      definition: fakeItemsDefinition(s.fakeRestBase),
    });
    const path = `/api/v1/mcp-servers/${server.id}`;
    await apiBot(s, server, ["list_items"]);
    const board = await ok(
      s.victor.request("POST", "/api/v1/channels", { name: "orders", layout: "board", visibility: "public" }),
    );
    const options = await ok(
      s.victor.request("GET", `/api/v1/watched-records/options?conversationId=${board.id}`),
    );
    expect(JSON.stringify(options)).not.toContain(server.id);
    await core.db.withTenant(ctx, async (tx) => {
      expect(JSON.stringify(await cellMcpServers(core, tx))).not.toContain(server.safeName);
      const [tool] = await tx.select().from(mcpServerTools).where(eq(mcpServerTools.serverId, server.id));
      expect(inventoryBinding([s.fakeRestBase], server, tool!)).toBeNull();
    });
    await fails(s.victor.request("POST", `${path}/probe`), 409, "api_connector_managed");
    for (const patch of [
      { url: "https://example.com" },
      { headers: [] },
      { authMode: "org_secret" },
      { transport: "sse" },
    ])
      await fails(s.victor.request("PATCH", path, patch), 409, "api_connector_managed");
    expect(s.fakeRest.stats().requests).toEqual([]);
    expect((await s.su.query("select url from app.mcp_servers where id=$1", [server.id])).rows).toEqual([
      { url: s.fakeRestBase },
    ]);
    expect((await s.victor.request("DELETE", path + "?clearConnections=true")).status).toBe(200);
    for (const table of ["api_connector_versions", "mcp_server_tools", "connector_accounts"])
      expect((await s.su.query(`select 1 from app.${table} where server_id=$1`, [server.id])).rowCount).toBe(
        0,
      );
  } finally {
    await s.stop();
  }
}, 60000);
