import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { afterAll, beforeAll } from "vitest";
import { messagingTest } from "./testing";

export function telegramFixture() {
  const env: Record<string, string> = {
    OCW_TEST_ROUTES: "on",
    OCW_MESSAGING_TELEGRAM: "on",
    OCW_EGRESS_TEST_HOSTS: "fake-messaging=127.0.0.1",
  };
  const token = () => `123456789:${randomBytes(28).toString("base64url")}`;
  const sends: Record<string, unknown>[] = [],
    offsets: number[] = [];
  let webhook = false,
    identity = 123456789;
  const updates: Record<string, unknown>[] = [];
  let next = 5;
  const push = (text: string) => {
    const id = next++,
      peer = 4503599627370494;
    updates.push({
      update_id: id,
      message: {
        message_id: id,
        date: Math.floor(Date.now() / 1000),
        chat: { type: "private", id: peer },
        from: { id: peer, is_bot: false },
        text,
      },
    });
  };
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    const data = JSON.parse(raw || "{}");
    const ok = (result: unknown) => res.end(JSON.stringify({ ok: true, result }));
    const route = req.url?.split("/").at(-1);
    if (route === "getMe") return ok({ id: identity, is_bot: true });
    if (route === "getWebhookInfo") return ok({ url: webhook ? "https://example.invalid" : "" });
    if (route === "getUpdates") {
      offsets.push(data.offset ?? 0);
      const batch = updates.filter((u) => Number(u.update_id) >= (data.offset ?? 0));
      if (!batch.length && data.timeout) await new Promise<void>((resolve) => setTimeout(resolve, 75));
      return ok(batch);
    }
    if (route === "sendMessage") {
      sends.push(data);
      return ok({ message_id: 99, chat: { id: Number(data.chat_id), type: "private" } });
    }
    res.writeHead(404).end();
  });
  beforeAll(async () => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No fixture server");
    env.OCW_MESSAGING_TEST_URL = `http://fake-messaging:${address.port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const get = messagingTest({ env });
  const account = async () => {
    const s = get(),
      path = "/api/v1/messaging/accounts";
    const create = await s.admin.client.request("POST", path, {
      provider: "telegram",
      mode: "shared",
      label: "Local peer",
    });
    const url = path + "/" + create.body?.id;
    await s.grant(s.member.userId, ["read"]);
    const acl = [
      { userId: s.admin.userId, operator: true, dispatcher: true, inbox: false },
      { userId: s.member.userId, operator: false, dispatcher: false, inbox: true },
    ];
    const setup = await s.admin.client.request("PATCH", url, {
      expectedRevision: 1,
      retentionDays: 5,
      acknowledgeExpiry: true,
      acl,
    });
    if (setup.status !== 200) throw new Error("Fixture setup refused.");
    return {
      url,
      linkId: String(create.body?.id),
      connect: (expectedRevision: number) =>
        s.admin.client.request("POST", url + "/telegram", { expectedRevision, token: token() }),
    };
  };
  return {
    get,
    account,
    token,
    push,
    offsets,
    sends,
    webhook: (v: boolean) => {
      webhook = v;
    },
    identity: (id: number) => {
      identity = id;
    },
  };
}
export async function eventually(check: () => Promise<boolean>, ms = 8000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Fixture state did not converge.");
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
  }
}
