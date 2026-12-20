import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { fixtureRpc } from "../../testing-mcp-client";
import { toolsFixture } from "../../testing-mcp-tools";

const setup = toolsFixture();
it("rechecks a delayed call and cannot authorize after upstream or member revocation", async () => {
  const { f, server, grant, channel, revoke } = setup();
  const { sdk, token, id } = await grant([{ kind: "conversation", id: channel }], ["chat:read", "chat:post"]);
  try {
    const input = {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "post",
        arguments: {
          conversationId: channel,
          body: "Held synthetic update",
          clientMessageId: randomUUID(),
        },
      },
    };
    // The third live status is the pre-effect check, with the receipt locked.
    const barrier = server.delayInspection(3);
    const pending = fixtureRpc(f, token, input);
    await Promise.race([
      barrier.entered,
      pending.then(() => {
        throw Error("Call ended before the effect check");
      }),
    ]);
    server.revoke(token);
    barrier.release();
    expect((await pending).status).toBe(401);
    expect((await revoke(id)).status).toBe(200);
    const rows = await f.su.query("select id from app.messages where client_message_id=$1", [
      input.params.arguments.clientMessageId,
    ]);
    expect(rows.rowCount).toBe(0);
  } finally {
    await sdk.close();
  }
});
it("restricts a reissued grant and rejects invocation replay across generations", async () => {
  const { grant, channel, f, revoke } = setup();
  const { sdk, call, id } = await grant([{ kind: "conversation", id: channel }], ["chat:read", "chat:post"]);
  const input = { conversationId: channel, body: "One result", clientMessageId: randomUUID() };
  try {
    expect(await call("post", input)).toMatchObject({ status: "ok" });
    expect(await call("read", { conversationId: f.dm })).toMatchObject({ status: "denied" });
    expect((await revoke(id)).status).toBe(200);
  } finally {
    await sdk.close();
  }
  const next = await grant([{ kind: "conversation", id: channel }], ["chat:post"]);
  try {
    expect((await next.sdk.listTools()).tools.map((t) => t.name)).toEqual(["post"]);
    expect(await next.call("post", input)).toMatchObject({ status: "conflict" });
    expect(
      (await f.su.query("select id from app.messages where client_message_id=$1", [input.clientMessageId]))
        .rowCount,
    ).toBe(1);
  } finally {
    await next.sdk.close();
    expect((await revoke(next.id)).status).toBe(200);
  }
});

it("discards a completed read after member revocation during the final live issuer check", async () => {
  const { server, channel, grant, revoke, f } = setup();
  const { sdk, token, id } = await grant([{ kind: "conversation", id: channel }], ["chat:read"]);
  const barrier = server.delayInspection(4);
  try {
    const pending = fixtureRpc(f, token, {
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: { name: "read", arguments: { conversationId: channel } },
    });
    await Promise.race([
      barrier.entered,
      pending.then(() => {
        throw Error("Read ended before release check");
      }),
    ]);
    expect((await revoke(id)).status).toBe(200);
    barrier.release();
    const response = await pending;
    expect(response.status).toBe(401);
    expect((await response.text()).length).toBe(0);
  } finally {
    barrier.release();
    await sdk.close();
  }
});
