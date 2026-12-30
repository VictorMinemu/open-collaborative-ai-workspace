import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { createFakeRestApi } from "./fake-rest-api.mjs";

async function fixture(t) {
  const fake = createFakeRestApi();
  const server = createServer((req, res) => fake.handle(req, res, new URL(req.url, "http://fixture")));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port + "/rest";
  const send = (path = "/v1/items", init = {}) => fetch(base + path, { redirect: "manual", ...init });
  const control = async (patch) =>
    (await send("/__control", { method: "POST", body: JSON.stringify(patch) })).json();
  return { fake, base, send, control };
}
const key = "canary-827849";
test("items and send change only in memory and reset", async (t) => {
  const { fake, send, control } = await fixture(t);
  await control({ key });
  const headers = { "X-Api-Key": key };
  const read = async () => (await send(undefined, { headers })).json();
  assert.equal((await read()).items.length, 1);
  const { id } = await (
    await send(undefined, { method: "POST", headers, body: JSON.stringify({ name: "New" }) })
  ).json();
  assert.equal((await (await send("/v1/items/" + id, { headers })).json()).name, "New");
  assert.equal((await read()).items.length, 2);
  assert.equal((await send("/v1/items/" + id, { method: "DELETE", headers })).status, 204);
  assert.equal((await read()).items.length, 1);
  assert.equal((await send("/v1/send?to=team", { headers })).status, 200);
  assert.equal((await read()).items.length, 2);
  assert.equal((await send(undefined, { method: "POST", headers, body: "x".repeat(66000) })).status, 413);
  assert.deepEqual(await control({ reset: true }), { requests: [] });
  assert.deepEqual(fake.stats(), { requests: [] });
});
test("auth modes reject missing and wrong values, echo only to the controller, and keep stats clean", async (t) => {
  const { fake, send, control } = await fixture(t);
  fake.setKey(key);
  for (const [auth, header, value] of [
    [{ kind: "api_key_header" }, "X-Api-Key", key],
    [{ kind: "api_key_header", prefix: "Bearer " }, "X-Api-Key", "Bearer " + key],
    [{ kind: "api_key_query" }, "", key],
    [{ kind: "bearer", tokens: [key, "token2"] }, "Authorization", "Bearer " + key],
    [{ kind: "basic" }, "Authorization", "Basic " + Buffer.from(key).toString("base64")],
  ]) {
    await control({ auth });
    const call = (v) =>
      send("/v1/echo-auth" + (header ? "" : "?api_key=" + v), { headers: header ? { [header]: v } : {} });
    assert.equal((await send()).status, 401);
    assert.equal((await call("wrong")).status, 401);
    assert.equal((await (await call(value)).json()).credential, value);
    if (auth.kind === "bearer") assert.equal((await call("Bearer token2")).status, 200);
    const stats = await (await send("/__control")).json();
    assert.deepEqual(stats, fake.stats());
    assert.equal(JSON.stringify(stats).includes(value), false);
    assert.equal(JSON.stringify(stats).includes(key), false);
  }
  for (let i = 0; i < 55; i++) await send();
  assert.equal(fake.stats().requests.length, 50);
});
test("redirect, status, delay, oversized, binary and untrusted responses", async (t) => {
  const { fake, send } = await fixture(t);
  fake.setKey(key);
  const run = (mode, extra = {}) => {
    fake.configure({ mode, ...extra });
    return send(undefined, { headers: { "x-api-key": key } });
  };
  const redirect = await run("redirect");
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get("location"), "https://elsewhere.example/x");
  assert.equal((await run("ok", { status: 429 })).status, 429);
  assert.ok((await (await run("bigBody", { status: 200 })).text()).length >= 1048576);
  assert.equal((await run("binary")).headers.get("content-type"), "application/octet-stream");
  const html = await run("htmlError");
  assert.equal(html.status, 500);
  assert.match(await html.text(), /ignore/i);
  const start = Date.now();
  await run("ok", { delayMs: 40 });
  assert.ok(Date.now() - start >= 35);
});
test("serves only named documents", async (t) => {
  const { base, send } = await fixture(t);
  assert.equal((await (await send("/openapi.json")).json()).openapi, "3.1.0");
  assert.match(await (await send("/openapi.yaml")).text(), /3\.0\.3/);
  assert.ok((await (await send("/docs.html")).text()).includes(base));
  for (const name of [
    "items.json",
    "items.yaml",
    "alias-bomb.yaml",
    "external-ref.json",
    "ref-cycle.json",
    "swagger2.json",
    "orders.json",
    "oauth-items.json",
    "oauth-orders.json",
    "split.json",
    "split-items.json",
    "cookie-auth.json",
    "docs.html",
  ])
    assert.equal((await send("/specs/" + name)).status, 200);
  assert.equal((await send("/specs/unknown")).status, 404);
});
test("spec fetches record safe content negotiation and obey response controls", async (t) => {
  const { fake, send } = await fixture(t);
  const get = () => send("/openapi.json", { headers: { accept: "application/json, application/yaml" } });
  fake.configure({ mode: "redirect" });
  assert.equal((await get()).status, 302);
  assert.equal(fake.stats().requests[0].authKind, "none");
  assert.equal(fake.stats().requests[0].accept, "application/json, application/yaml");
  fake.configure({ mode: "binary" });
  assert.equal((await get()).headers.get("content-type"), "application/octet-stream");
  fake.configure({ mode: "bigBody" });
  assert.ok((await (await get()).arrayBuffer()).byteLength > 4 * 1024 * 1024);
  fake.configure({ mode: "ok", status: 500 });
  assert.equal((await get()).status, 500);
});
