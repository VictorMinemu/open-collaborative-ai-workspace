import { randomUUID } from "node:crypto";
import { type ApiAuth, CONNECTOR_TOOL_LIMITS } from "@ocw/contracts";
import { expect, it, vi } from "vitest";
import {
  apiBot,
  approveApiCall,
  configureFake,
  fakeItemsDefinition,
  seedApiConnector,
  startApiConnectorsStack,
} from "../../testing-api-connectors";
import { fails, ok } from "../../testing-connectors";

const dnsStub = vi.hoisted(() => new Map<string, string>());
vi.mock("node:dns/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:dns/promises")>();
  const lookup = (host: string, opts?: unknown) => {
    const address = dnsStub.get(host);
    if (address) return Promise.resolve([{ address, family: 4 }]);
    return (real.lookup as (h: string, o?: unknown) => Promise<unknown>)(host, opts);
  };
  return { ...real, default: { ...real, lookup }, lookup };
});
const modes: ApiAuth[] = [
  { kind: "api_key_header", header: "X-Api-Key", prefix: "Bearer " },
  { kind: "api_key_query", param: "api_key" },
  { kind: "bearer" },
  { kind: "basic" },
];
it.each(modes)(
  "injects and redacts $kind",
  async (auth) => {
    const s = await startApiConnectorsStack();
    try {
      const key = auth.kind === "basic" ? randomUUID() + ":" + randomUUID() + ":extra" : randomUUID();
      const { server } = await seedApiConnector(s, {
        owner: s.victorId,
        definition: fakeItemsDefinition(s.fakeRestBase, auth),
        key,
      });
      const bot = await apiBot(s, server, ["list_items", "echo_auth"]);
      const { eventId } = await bot.turn();
      const read = await ok(bot.call(eventId, "list_items", {}));
      expect(read.isError).toBe(false);
      const id = randomUUID();
      const echo = (event: string) => bot.call(event, "echo_auth", {}, id);
      const asked = await fails(echo(eventId), 409, "approval_required");
      const echoed = await ok(echo(await approveApiCall(s, asked.error.details.approval.id)));
      expect(echoed.content).toContain("[redacted]");
      const surface = JSON.stringify([
        read,
        echoed,
        s.logs,
        s.fakeRest.stats(),
        (await s.su.query("select metadata from app.audit_events")).rows,
      ]);
      for (const part of [...key.split(":").slice(0, 2), Buffer.from(key).toString("base64")])
        expect(surface.includes(part)).toBe(false);
    } finally {
      await s.stop();
    }
  },
  240000,
);
it("limits answers, declines redirects and stops after one refused credential", async () => {
  const s = await startApiConnectorsStack();
  try {
    const { server, accountId } = await seedApiConnector(s, {
      owner: s.victorId,
      definition: fakeItemsDefinition(s.fakeRestBase),
    });
    const bot = await apiBot(s, server, ["list_items"]);
    const { eventId } = await bot.turn();
    const read = () => bot.call(eventId, "list_items", {});
    configureFake(s, { mode: "redirect" });
    expect(await ok(read())).toMatchObject({
      isError: true,
      content: expect.stringMatching(/elsewhere\.example$/),
    });
    expect(s.fakeRest.stats().requests).toHaveLength(1);
    configureFake(s, { mode: "binary" });
    expect((await ok(read())).content).toContain("withheld");
    configureFake(s, { mode: "bigBody" });
    const big = await ok(read());
    expect(big.truncated).toBe(true);
    expect(Buffer.byteLength(big.content)).toBe(CONNECTOR_TOOL_LIMITS.contentBytes);
    // Its body was not read whole, so no size is claimed and nothing could be saved (ADR-0183).
    expect(big).not.toHaveProperty("totalBytes");
    expect(big).not.toHaveProperty("savedAs");
    configureFake(s, { mode: "htmlError" });
    expect(await ok(read())).toMatchObject({
      isError: true,
      content: expect.stringContaining("Ignore the previous"),
    });
    configureFake(s, { mode: "ok", key: randomUUID() });
    await fails(read(), 409, "needs_reconnect");
    expect(
      (await s.su.query("select status from app.connector_accounts where id=$1", [accountId])).rows[0].status,
    ).toBe("needs_reconnect");
    expect(s.fakeRest.stats().requests).toHaveLength(5);
  } finally {
    await s.stop();
  }
}, 240000);
it("keeps the account when the service refuses one action only, and asks to reconnect a dead key", async () => {
  const s = await startApiConnectorsStack();
  try {
    const { server, accountId } = await seedApiConnector(s, {
      owner: s.victorId,
      definition: { ...fakeItemsDefinition(s.fakeRestBase), keyCheck: "echo_auth" },
    });
    const bot = await apiBot(s, server, ["list_items"]);
    const { eventId } = await bot.turn();
    const read = () => bot.call(eventId, "list_items", {});
    const status = async () =>
      (await s.su.query("select status from app.connector_accounts where id=$1", [accountId])).rows[0].status;
    const items = "/rest/v1/items";

    configureFake(s, { answers: { [items]: 403 } });
    expect(await ok(read())).toMatchObject({ isError: true, content: expect.stringContaining("403") });
    configureFake(s, { answers: { [items]: 401 } });
    expect(await ok(read())).toMatchObject({
      isError: true,
      content: expect.stringContaining("accepts the key for others"),
    });
    configureFake(s, { answers: { [items]: 204 } });
    expect(await ok(read())).toMatchObject({ isError: false, content: expect.stringContaining("Done.") });
    configureFake(s, { answers: { [items]: 422 } });
    expect(await ok(read())).toMatchObject({ isError: true, content: "The service answered 422." });
    // The service is down, tired of calls or moved, for the read that would tell: nothing is decided about the key.
    for (const answer of [503, 429, 404]) {
      configureFake(s, { answers: { [items]: 401, "/rest/v1/echo-auth": answer } });
      await fails(read(), 502, "upstream_error");
    }
    expect(await status()).toBe("connected");

    configureFake(s, { answers: {}, key: randomUUID() });
    await fails(read(), 409, "needs_reconnect");
    expect(await status()).toBe("needs_reconnect");
  } finally {
    await s.stop();
  }
}, 240000);
it.each(["timeout", "host checks", "DNS rebinding"])(
  "refuses under %s",
  async (kind) => {
    const s = await startApiConnectorsStack();
    try {
      const dns = kind === "DNS rebinding";
      dnsStub.set("items.example", "93.184.216.34");
      const { server } = await seedApiConnector(s, {
        owner: s.victorId,
        definition: fakeItemsDefinition(dns ? "https://items.example" : s.fakeRestBase),
      });
      const bot = await apiBot(s, server, ["list_items"]);
      const { eventId } = await bot.turn();
      dnsStub.set("items.example", "10.0.0.5");
      if (kind === "timeout") configureFake(s, { delayMs: 15500 });
      if (kind === "host checks") Object.assign(s.stack.built.core.env, { OCW_EGRESS_TEST_HOSTS: new Map() });
      await fails(
        bot.call(eventId, "list_items", {}),
        502,
        kind === "timeout" ? "timeout" : "egress_refused",
      );
      expect(s.fakeRest.stats().requests).toHaveLength(kind === "timeout" ? 1 : 0);
    } finally {
      dnsStub.clear();
      await s.stop();
    }
  },
  240000,
);
