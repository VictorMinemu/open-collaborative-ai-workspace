import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { handleFakeMessaging } from "./fake-messaging.mjs";

async function setup(t) {
  const key = randomBytes(32).toString("hex");
  const handle = handleFakeMessaging(key);
  const server = createServer(async (req, res) => {
    if (!(await handle(req, res))) res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body = {}, headers = {}) =>
    fetch(url + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const rpc = async (body) => {
    const result = await post("/__messaging", body, { authorization: `Bearer ${key}` });
    assert.equal(result.status, 200);
    return result.json();
  };
  return { post, rpc, key };
}
test("requires an explicit run secret, handles only synthetic credentials, and keeps diagnostics content-free", async (t) => {
  assert.throws(() => handleFakeMessaging("invalid"));
  const { post, rpc } = await setup(t);
  assert.equal((await post("/__messaging", { op: "new" })).status, 403);
  const { id, token } = await rpc({ op: "new" });
  const bot = async (method, data) => (await post(`/bot${token}/${method}`, data)).json();
  assert.equal((await bot("getMe")).result.is_bot, true);
  assert.equal((await post(`/bot${token}/deleteWebhook`)).status, 404);
  await rpc({ op: "hook", id, on: true });
  assert.equal(!!(await bot("getWebhookInfo")).result.url, true);
  await rpc({ op: "events", id, items: ["ticket", "baja"] });
  const first = await bot("getUpdates", { timeout: 0 });
  assert.equal(first.result.length, 2);
  assert.equal((await bot("getUpdates", { offset: first.result.at(-1).update_id + 1 })).result.length, 0);
  const chat_id = first.result[0].message.chat.id;
  assert.equal((await bot("sendMessage", { chat_id, text: "PRIVATE_MARKER" })).ok, false);
  await bot("sendMessage", {
    chat_id: String(chat_id),
    text: "PRIVATE_MARKER",
    link_preview_options: { is_disabled: true },
    allow_paid_broadcast: false,
  });
  const status = await rpc({ op: "stats", id });
  assert.equal(status.sends, 1);
  assert.ok(
    !JSON.stringify(status).includes("PRIVATE_MARKER") &&
      !JSON.stringify(status).includes(token) &&
      !JSON.stringify(status).includes(String(chat_id)),
  );
  const invalid = await post("/__messaging", { op: "events", id, items: ["arbitrary"] });
  assert.equal(invalid.status, 403);
});
test("queues peer events by account and epoch and counts only bounded synthetic model requests", async (t) => {
  const { rpc, post, key } = await setup(t),
    id = randomUUID();
  await rpc({ op: "attach", id, epoch: 4 });
  await rpc({ op: "events", id, items: ["open", "baja"] });
  assert.equal((await rpc({ op: "pull", id, epoch: 3 })).stale, true);
  assert.deepEqual(
    (await rpc({ op: "pull", id, epoch: 4 })).events.map((e) => e.kind),
    ["open", "baja"],
  );
  const headers = {
    "x-ocw-model-revision": `fixture-${createHash("sha256").update(key).digest("hex").slice(0, 20)}`,
  };
  const answer = await post(
    "/v1/chat/completions",
    {
      model: "mock-1",
      messages: [
        { role: "system", content: "Public" },
        { role: "user", content: "ticket" },
      ],
      max_tokens: 512,
    },
    headers,
  );
  assert.equal(answer.status, 200);
  const stats = await rpc({ op: "modelStats" });
  assert.equal(stats.calls, 1);
  assert.equal(stats.leaks, 0);
});
test("queues the personal peer signals only for an attached account (34-20)", async (t) => {
  const { rpc, post, key } = await setup(t),
    id = randomUUID();
  const signals = ["pair_code", "personal_history", "personal_text"];
  const auth = { authorization: `Bearer ${key}` };
  assert.equal((await post("/__messaging", { op: "events", id, items: signals }, auth)).status, 404);
  await rpc({ op: "attach", id, epoch: 2 });
  await rpc({ op: "events", id, items: signals, slot: 3 });
  const batch = (await rpc({ op: "pull", id, epoch: 2 })).events;
  assert.deepEqual(
    batch.map((e) => [e.kind, e.slot]),
    signals.map((kind) => [kind, 3]),
  );
});
test("independent run keys never reuse the fixed synthetic account after a clean restart", async (t) => {
  const first = await setup(t),
    second = await setup(t);
  const id = randomUUID();
  const a = await first.rpc({ op: "attach", id, epoch: 1 });
  const b = await second.rpc({ op: "attach", id, epoch: 1 });
  assert.ok(a.identity !== b.identity);
  assert.ok(a.identity === (await first.rpc({ op: "attach", id, epoch: 3 })).identity);
});
