// node --test infra/fake-model/
// The fake FX sources (07.19-09, D-07): Airwallex's live-rate JSON and the ECB daily XML, mounted under `/fx/` in the
// fake model server, with a control to change the rate or make a source fail. Never the real Airwallex or ECB.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { createFakeFx, FAKE_FX_DEFAULTS } from "./fake-fx.mjs";
import { createFakeModelServer } from "./server.mjs";

let server;
let base;

before(async () => {
  server = createFakeModelServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(
  () =>
    new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    }),
);

const control = (patch) =>
  fetch(`${base}/fx/__control`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  });

beforeEach(async () => {
  assert.equal((await control({ reset: true })).status, 200);
});

describe("fake FX sources (mounted in the fake model server)", () => {
  it("answers Airwallex's live-rate shape with EUR as the base for USD/EUR", async () => {
    const res = await fetch(`${base}/fx/airwallex/liveRate?sellCcy=USD&buyCcy=EUR`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /application\/json/);
    assert.deepEqual(await res.json(), {
      rateDate: 1796662020000,
      source: "AWX",
      sellCcy: "USD",
      buyCcy: "EUR",
      ccyPair: "EURUSD",
      rate: 1.087015,
    });
  });

  it("answers the ECB daily file with single-quoted cubes", async () => {
    const res = await fetch(`${base}/fx/ecb/eurofxref-daily.xml`);
    assert.equal(res.status, 200);
    const xml = await res.text();
    assert.match(xml, /<Cube time='2026-12-07'>/);
    assert.match(xml, /<Cube currency='USD' rate='1\.0865'\/>/);
    assert.match(xml, /<Cube currency='JPY' rate='163\.42'\/>/);
  });

  it("refuses an Airwallex request without both currencies", async () => {
    const res = await fetch(`${base}/fx/airwallex/liveRate?sellCcy=USD`);
    assert.equal(res.status, 400);
  });

  it("__control changes the rates and reports the state and the last requests", async () => {
    const set = await control({ airwallexRate: 1.1, ecbRates: { USD: "1.1001" }, ecbDay: "2026-12-04" });
    assert.equal(set.status, 200);
    assert.equal(
      (await (await fetch(`${base}/fx/airwallex/liveRate?sellCcy=USD&buyCcy=EUR`)).json()).rate,
      1.1,
    );
    const xml = await (await fetch(`${base}/fx/ecb/eurofxref-daily.xml`)).text();
    assert.match(xml, /<Cube time='2026-12-04'>/);
    assert.match(xml, /<Cube currency='USD' rate='1\.1001'\/>/);
    assert.doesNotMatch(xml, /JPY/);
    const state = await (await fetch(`${base}/fx/__control`)).json();
    assert.equal(state.airwallexRate, 1.1);
    assert.deepEqual(state.requests.slice(-2), [
      { source: "airwallex", query: "?sellCcy=USD&buyCcy=EUR" },
      { source: "ecb", query: "" },
    ]);
  });

  it("__control forces a status on one source only", async () => {
    await control({ fail: "airwallex", status: 500 });
    assert.equal((await fetch(`${base}/fx/airwallex/liveRate?sellCcy=USD&buyCcy=EUR`)).status, 500);
    assert.equal((await fetch(`${base}/fx/ecb/eurofxref-daily.xml`)).status, 200);
    await control({ fail: "ecb" });
    assert.equal((await fetch(`${base}/fx/ecb/eurofxref-daily.xml`)).status, 500);
    assert.equal((await fetch(`${base}/fx/airwallex/liveRate?sellCcy=USD&buyCcy=EUR`)).status, 200);
  });

  it("__control forces a redirect (not followed here) and a raw body", async () => {
    await control({ fail: "both", redirect: "http://169.254.169.254/latest/" });
    const redirected = await fetch(`${base}/fx/ecb/eurofxref-daily.xml`, { redirect: "manual" });
    assert.equal(redirected.status, 302);
    assert.equal(redirected.headers.get("location"), "http://169.254.169.254/latest/");
    await control({ redirect: null, body: "not json" });
    const raw = await fetch(`${base}/fx/airwallex/liveRate?sellCcy=USD&buyCcy=EUR`);
    assert.equal(raw.status, 200);
    assert.equal(await raw.text(), "not json");
  });

  it("refuses an invalid control and keeps the state", async () => {
    assert.equal((await control({ fail: "everything" })).status, 400);
    assert.equal((await control({ airwallexRate: "1.2" })).status, 400);
    const state = await (await fetch(`${base}/fx/__control`)).json();
    assert.equal(state.fail, null);
    assert.equal(state.airwallexRate, FAKE_FX_DEFAULTS.airwallexRate);
  });

  it("answers 404 for an unknown /fx/ path", async () => {
    assert.equal((await fetch(`${base}/fx/other`)).status, 404);
  });

  it("delayMs holds a source answer (a slow source), and is bounded", async () => {
    assert.equal((await control({ delayMs: 30_001 })).status, 400);
    assert.equal((await control({ delayMs: 300 })).status, 200);
    const started = Date.now();
    const res = await fetch(`${base}/fx/airwallex/liveRate?sellCcy=USD&buyCcy=EUR`);
    assert.equal(res.status, 200);
    assert.ok(Date.now() - started >= 280);
    assert.equal((await (await control({ reset: true })).json()).delayMs, 0);
  });
});

describe("createFakeFx in-process", () => {
  it("does not claim paths outside /fx/", () => {
    const fx = createFakeFx();
    assert.equal(fx({ method: "GET" }, {}, new URL("http://x/v1/models")), false);
  });

  it("control() applies a patch and throws on an invalid one", () => {
    const fx = createFakeFx();
    assert.equal(fx.control({ airwallexRate: 1.2 }).airwallexRate, 1.2);
    assert.throws(() => fx.control({ status: 42 }), /status must be 100-599/);
    assert.equal(fx.control({ reset: true }).airwallexRate, FAKE_FX_DEFAULTS.airwallexRate);
  });
});
