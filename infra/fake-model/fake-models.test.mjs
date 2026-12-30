// node --test infra/fake-model/
// The providers' lists of models, invented future ones included (ADR-0187).
import assert from "node:assert/strict";
import { after, before, beforeEach, it } from "node:test";
import { createFakeModelServer } from "./server.mjs";

let server;
let base;
before(async () => {
  server = createFakeModelServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((resolve) => server.close(resolve)));
beforeEach(() => fetch(`${base}/__fake/model-lists`, { method: "DELETE" }));

const get = async (path, headers = {}) => {
  const res = await fetch(`${base}${path}`, { headers });
  return { status: res.status, body: await res.text() };
};
const ids = ({ body }) => (JSON.parse(body).data ?? JSON.parse(body).models).map((m) => m.id ?? m.slug);

it("lists tomorrow's models only to a key that asks for them", async () => {
  const claude = await get("/v1/models?limit=1000", {
    "x-api-key": "sk-future-models",
    "anthropic-version": "2023-06-01",
  });
  assert.ok(ids(claude).includes("claude-opus-6"));
  assert.ok(ids(await get("/v1/models", { authorization: "Bearer sk-future-models" })).includes("gpt-7-sol"));
  // Everybody else's list is the one it always was.
  assert.deepEqual(ids(await get("/v1/models", { authorization: "Bearer sk-other" })), ["mock-1", "mock-2"]);
});

it("answers the public catalogue without a key, and the plan's list only to a sign-in with a version", async () => {
  assert.ok(ids(await get("/catalogue/models")).includes("openai/gpt-7.1-sol"));
  assert.equal((await get("/backend-api/codex/models")).status, 401);
  const auth = { authorization: "Bearer plan-token" };
  assert.equal((await get("/backend-api/codex/models", auth)).status, 400);
  const plan = await get("/backend-api/codex/models?client_version=0.172.0", auth);
  assert.ok(ids(plan).includes("gpt-7-astra"));
});

it("gives one key its own answer, and leaves the others alone", async () => {
  const set = await fetch(`${base}/__fake/model-lists`, {
    method: "POST",
    body: JSON.stringify({ key: "sk-down", status: 503 }),
  });
  assert.equal(set.status, 204);
  assert.equal((await get("/v1/models", { authorization: "Bearer sk-down" })).status, 503);
  assert.equal((await get("/v1/models", { authorization: "Bearer sk-future-models" })).status, 200);
});
