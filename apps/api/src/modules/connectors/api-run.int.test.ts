import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  apiBot,
  approveApiCall,
  fakeItemsDefinition,
  seedApiConnector,
  startApiConnectorsStack,
} from "../../testing-api-connectors";
import { assertNoGlobalFetch, fails, ok } from "../../testing-connectors";
import { pinAccountVersion } from "./api-versions";
import { accessTokenFor } from "./credentials";

it("a bot reads with the owner's key, asks before a write, and only executes the account's pinned version", async () => {
  const s = await startApiConnectorsStack();
  try {
    const definition = fakeItemsDefinition(s.fakeRestBase);
    const { server, accountId, version, publish, key } = await seedApiConnector(s, {
      owner: s.victorId,
      definition,
    });
    await publish({
      ...definition,
      baseUrl: `${definition.baseUrl}/revised`,
      tools: [
        ...definition.tools,
        { ...definition.tools[1]!, name: "delete_item", method: "DELETE", readOnly: false },
      ],
    });
    const bot = await apiBot(s, server, ["list_items", "get_item", "create_item", "delete_item"]);
    const turn = await bot.turn();
    expect(turn.tools).toContain(`${server.safeName}__list_items`);
    expect(turn.toolFlags[`${server.safeName}__create_item`].approval).toBe("always");
    expect(turn.toolFlags[`${server.safeName}__list_items`].approval).not.toBe("always");
    const read = await ok(bot.call(turn.eventId, "list_items", {}));
    expect(read.isError).toBe(false);
    expect(JSON.parse(read.content).items).toHaveLength(1);
    expect(s.fakeRest.stats().requests).toEqual([
      { method: "GET", path: "/rest/v1/items", authKind: "api_key_header", queryKeys: [] },
    ]);
    await fails(bot.call(turn.eventId, "get_item", {}), 409, "arguments_invalid");
    const metadata = async () =>
      (await s.su.query("select metadata from app.audit_events")).rows.map((r) => r.metadata);
    expect(await metadata()).toContainEqual(
      expect.objectContaining({
        accountId,
        audience: "owner",
        surface: "bot_turn",
        transport: "http-api",
        apiVersionId: version.id,
        host: new URL(s.fakeRestBase).host,
        method: "GET",
        httpStatus: 200,
        bytes: Buffer.byteLength(read.content),
      }),
    );
    await ok(bot.call(turn.eventId, "get_item", { id: "../admin" }));
    expect(s.fakeRest.stats().requests.at(-1)?.path).toBe("/rest/v1/items/..%2Fadmin");
    await fails(bot.call(turn.eventId, "delete_item", { id: "1" }), 409, "not_in_turn");
    expect(s.fakeRest.stats().requests.some((r) => r.method === "DELETE")).toBe(false);

    const name = `Item ${randomUUID()}`;
    const writeId = randomUUID();
    const write = (eventId: string) => bot.call(eventId, "create_item", { name }, writeId);
    const asked = await fails(write((await bot.turn()).eventId), 409, "approval_required");
    const posts = () => s.fakeRest.stats().requests.filter((r) => r.method === "POST");
    expect(posts()).toHaveLength(0);
    const resumed = await approveApiCall(s, asked.error.details.approval.id);
    const answer = await ok(write(resumed));
    expect(JSON.parse(answer.content)).toMatchObject({ name });
    expect(posts()).toHaveLength(1);
    const audit = JSON.stringify(await metadata());
    const logs = s.logs.join("\n");
    for (const surface of [audit, logs]) {
      expect(surface.includes("/v1/items")).toBe(false);
      expect(surface.includes(name)).toBe(false);
    }
    expect(JSON.stringify([read, answer, audit, logs, s.fakeRest.stats()]).includes(key)).toBe(false);
    expect(s.globalFakeCalls).toEqual([]);
    assertNoGlobalFetch(s);
  } finally {
    await s.stop();
  }
}, 240000);

it("uses a changed base path only after the account is pinned to it", async () => {
  const s = await startApiConnectorsStack();
  try {
    const { core } = s.stack.built;
    const definition = fakeItemsDefinition(s.fakeRestBase);
    const { server, accountId, version, publish } = await seedApiConnector(s, {
      owner: s.victorId,
      definition: { ...definition, baseUrl: `${s.fakeRestBase}/legacy` },
    });
    const next = await publish(definition);
    await core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
      pinAccountVersion(tx, { accountId, versionId: next.id }, core),
    );
    // A claimed call cannot recover a token if the account moved between claim and dispatch.
    const account = {
      principal: "account",
      accountId,
      custody: "member",
      organizationId: s.orgA,
      serverId: server.id,
      actingUserId: s.victorId,
    } as const;
    expect((await accessTokenFor(core, account)).ok).toBe(false);
    expect((await accessTokenFor(core, { ...account, apiVersionId: version.id })).ok).toBe(false);
    const bot = await apiBot(s, server, ["list_items"]);
    const read = await ok(bot.call((await bot.turn()).eventId, "list_items", {}));
    expect(read.isError).toBe(false);
    expect(s.fakeRest.stats().requests.map((r) => r.path)).toEqual(["/rest/v1/items"]);
  } finally {
    await s.stop();
  }
}, 30000);
