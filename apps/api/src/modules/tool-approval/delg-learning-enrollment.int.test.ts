import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  adaptiveFixture,
  installInventory,
  inventoryBot,
  inventoryRequest,
  adaptivePath as path,
} from "../../testing-adaptive";
import { ok } from "../../testing-tool-approvals";

const setup = adaptiveFixture();
it("requires an installed operator-verified instance with neither cell access nor credentials", async () => {
  const f = setup(),
    post = "/api/v1/mcp-servers";
  expect((await f.sam.request("POST", post, inventoryRequest(f))).status).toBe(403);
  for (const change of [
    { url: f.url("c") },
    { url: `${f.url("a")}?debug=1` },
    { transport: "sse" },
    { trustedChaining: true },
    { memberHeaderName: "X-Example" },
    { accountChoice: "ask" },
    { headers: [{ name: "X-Example", value: randomUUID() }] },
  ])
    expect((await f.victor.request("POST", post, { ...inventoryRequest(f), ...change })).status).not.toBe(
      200,
    );
  const server = await installInventory(f),
    twin = await installInventory(f, "b");
  expect(server.headers).toEqual([]);
  expect(server.id).not.toBe(twin.id);
  expect((await f.victor.request("PATCH", `${post}/${server.id}`, { url: f.url("b") })).status).not.toBe(200);
  expect(
    (await f.victor.request("PATCH", `${post}/${server.id}`, { trustedChaining: true })).status,
  ).not.toBe(200);
  expect((await f.eve.request("GET", `${post}/${server.id}`)).status).toBe(404);
  expect(await f.stats()).toBe(0);
});
it("shows exactly the installation granted on this personal bot and no other member's personal choices", async () => {
  const f = setup(),
    server = await installInventory(f);
  const bot = await inventoryBot(f, server);
  const opts = `${path}/options?agentId=${bot.agentId}`;
  const choices = await ok(f.sam.request("GET", opts));
  expect(choices.items).toMatchObject([
    { installationId: server.id, operation: "read_record", installation: server.name },
  ]);
  for (const actor of [f.eve, f.victor, f.marta]) expect((await actor.request("GET", opts)).status).toBe(404);
  const admin = await ok(f.victor.request("GET", `${path}/review`));
  expect(JSON.stringify(admin)).not.toContain(bot.agentId);
  expect((await f.sam.request("GET", `${path}/review`)).status).toBe(403);
});
