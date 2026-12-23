import { expect, it } from "vitest";
import {
  apiBot,
  apiCell,
  fakeItemsDefinition,
  seedApiConnector,
  startApiConnectorsStack,
} from "../../testing-api-connectors";
import { fails } from "../../testing-connectors";

it("refuses API connectors in the general HTTP connector form", async () => {
  const s = await startApiConnectorsStack();
  try {
    const { server } = await seedApiConnector(s, {
      owner: s.victorId,
      definition: fakeItemsDefinition(s.fakeRestBase),
    });
    const bot = await apiBot(s, server, ["list_items"]);
    const { eventId } = await bot.turn();
    await fails(
      apiCell(s, "/http-requests", {
        agentId: bot.agentId,
        eventId,
        handle: server.safeName,
        method: "POST",
        url: server.url,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "list_items", arguments: {} },
        }),
      }),
      409,
      "not_in_turn",
    );
    expect(s.fakeRest.stats().requests).toEqual([]);
  } finally {
    await s.stop();
  }
}, 30000);
