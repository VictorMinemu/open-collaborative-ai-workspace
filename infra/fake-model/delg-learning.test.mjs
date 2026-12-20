import assert from "node:assert/strict";
import { once } from "node:events";
import { after, before, it } from "node:test";
import { FAKE_MCP_TOOLS } from "./fake-mcp.mjs";
import { createFakeModelServer } from "./server.mjs";

const server = createFakeModelServer({ mcpToken: "" });
let base;
before(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(resolve));
});
async function api(prefix) {
  const init = await send("initialize", { protocolVersion: "2025-03-26" });
  const session = init.headers.get("mcp-session-id");
  assert.ok(session);
  await init.json();
  function send(method, params, token) {
    return fetch(`${base}${prefix}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { "mcp-session-id": token } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  }
  return {
    tools: async () => (await (await send("tools/list", {}, session)).json()).result.tools,
    call: async (args) =>
      await (await send("tools/call", { name: "read_record", arguments: args }, session)).json(),
    stats: async () => (await fetch(`${base}${prefix}/stats`)).json(),
  };
}
it("presents two look-alike installations and leaves the original MCP tool list unchanged", async () => {
  const original = await api("");
  assert.deepEqual(await original.tools(), FAKE_MCP_TOOLS);
  const a = await api("/inventory/a"),
    b = await api("/inventory/b");
  const tools = await a.tools();
  assert.deepEqual(
    tools.map((t) => t.name),
    ["read_record"],
  );
  assert.deepEqual(tools, await b.tools());
  assert.deepEqual(await a.stats(), { calls: 0 });
  assert.equal((await a.call({ id: 17 })).result.content[0].text, '{"available":true}');
  assert.equal((await b.call({ id: 18 })).result.content[0].text, '{"available":false}');
  for (const args of [{ id: 0 }, { id: "1" }, { id: 1, x: 2 }]) assert.ok((await a.call(args)).error);
  assert.deepEqual(await a.stats(), { calls: 1 });
  assert.deepEqual(await b.stats(), { calls: 1 });
  assert.equal((await a.call({ id: 21 })).result.isError, true);
  assert.match((await a.call({ id: 22 })).result.content[0].text, /unexpected/);
  await assert.rejects(a.call({ id: 23 }));
  const started = Date.now();
  await a.call({ id: 24 });
  assert.ok(Date.now() - started >= 150);
  assert.deepEqual(await a.stats(), { calls: 5 });
  assert.deepEqual(await b.stats(), { calls: 1 });
});
