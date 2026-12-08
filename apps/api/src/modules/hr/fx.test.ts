import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFakeFx, type FakeFxHandler } from "../../../../../infra/fake-model/fake-fx.mjs";
import { createEgress } from "../../lib/egress";
import { FX_FETCH_MAX_BYTES, FX_FETCH_TIMEOUT_MS, type FxSourceUrls, fetchFxQuote } from "./fx";

/**
 * 07.19-09 (D-07, HRC-05): a rate is read only through the egress guard. The fake FX sources run on a loopback port
 * reached as the test host `fake-fx`, exactly as the integration stacks and the e2e do; nothing here reaches a real
 * network.
 */

let fx: FakeFxHandler;
let server: Server;
let urls: FxSourceUrls;
const egress = createEgress({ platformHosts: [], testHosts: new Map([["fake-fx", "127.0.0.1"]]) });

beforeAll(async () => {
  fx = createFakeFx();
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!fx(req, res, url)) res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  urls = {
    airwallex: `http://fake-fx:${port}/fx/airwallex/liveRate`,
    ecb: `http://fake-fx:${port}/fx/ecb/eurofxref-daily.xml`,
  };
});

afterAll(
  () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
);

beforeEach(() => {
  fx.control({ reset: true });
});

describe("fetchFxQuote", () => {
  it("bounds every read at 64 KB and 10 s", () => {
    expect(FX_FETCH_MAX_BYTES).toBe(65_536);
    expect(FX_FETCH_TIMEOUT_MS).toBe(10_000);
  });

  it("reads Airwallex's live rate as 1 EUR = 1.087015 USD and keeps the raw body", async () => {
    const result = await fetchFxQuote(egress, urls, { source: "airwallex", pay: "USD", funding: "EUR" });
    expect(result).toMatchObject({
      ok: true,
      quote: {
        base: "EUR",
        quote: "USD",
        rate: "1.087015",
        source: "airwallex",
        rateAt: new Date(1796662020000).toISOString(),
      },
    });
    if (!result.ok) throw new Error("unreachable");
    expect(JSON.parse(result.payload)).toMatchObject({ sellCcy: "USD", buyCcy: "EUR", ccyPair: "EURUSD" });
    expect(fx.state().requests.at(-1)).toEqual({ source: "airwallex", query: "?sellCcy=USD&buyCcy=EUR" });
  });

  it("reads the ECB reference rate for the non-EUR side of the pair", async () => {
    fx.control({ ecbRates: { USD: "1.0865", GBP: "0.83125" } });
    const usd = await fetchFxQuote(egress, urls, { source: "ecb", pay: "USD", funding: "EUR" });
    expect(usd).toMatchObject({
      ok: true,
      quote: { base: "EUR", quote: "USD", rate: "1.0865", source: "ecb", rateAt: "2026-12-07T00:00:00Z" },
    });
    if (!usd.ok) throw new Error("unreachable");
    expect(usd.payload).toContain("<Cube currency='USD' rate='1.0865'/>");
    const gbp = await fetchFxQuote(egress, urls, { source: "ecb", pay: "EUR", funding: "GBP" });
    expect(gbp).toMatchObject({ ok: true, quote: { base: "EUR", quote: "GBP", rate: "0.83125" } });
  });

  it("answers fx_unavailable on a server error, without guessing a rate", async () => {
    fx.control({ fail: "airwallex", status: 500 });
    expect(await fetchFxQuote(egress, urls, { source: "airwallex", pay: "USD", funding: "EUR" })).toEqual({
      ok: false,
      code: "fx_unavailable",
      detail: "status_500",
    });
  });

  it("never follows a redirect (the guard forces manual): fx_unavailable", async () => {
    fx.control({ fail: "both", redirect: "http://169.254.169.254/latest/meta-data/" });
    expect(await fetchFxQuote(egress, urls, { source: "airwallex", pay: "USD", funding: "EUR" })).toEqual({
      ok: false,
      code: "fx_unavailable",
      detail: "status_302",
    });
    expect(await fetchFxQuote(egress, urls, { source: "ecb", pay: "USD", funding: "EUR" })).toMatchObject({
      ok: false,
      code: "fx_unavailable",
    });
  });

  it("answers fx_invalid when the body is not the verified shape", async () => {
    fx.control({ fail: "airwallex", body: "<html>rate limited</html>" });
    expect(await fetchFxQuote(egress, urls, { source: "airwallex", pay: "USD", funding: "EUR" })).toEqual({
      ok: false,
      code: "fx_invalid",
      detail: "invalid_json",
    });
    fx.control({ fail: "ecb", body: "<Cube time='2026-12-07'><Cube currency='GBP' rate='0.8'/></Cube>" });
    expect(await fetchFxQuote(egress, urls, { source: "ecb", pay: "USD", funding: "EUR" })).toEqual({
      ok: false,
      code: "fx_invalid",
      detail: "currency_missing",
    });
  });

  it("answers fx_invalid when the source quotes another pair than the one asked", async () => {
    fx.control({
      fail: "airwallex",
      body: JSON.stringify({
        rateDate: 1796662020000,
        source: "AWX",
        sellCcy: "GBP",
        buyCcy: "EUR",
        ccyPair: "EURGBP",
        rate: 0.83,
      }),
    });
    expect(await fetchFxQuote(egress, urls, { source: "airwallex", pay: "USD", funding: "EUR" })).toEqual({
      ok: false,
      code: "fx_invalid",
      detail: "pair_mismatch",
    });
  });

  it("answers fx_invalid on a body past 64 KB (read capped, never parsed)", async () => {
    fx.control({ fail: "ecb", body: `<x>${" ".repeat(70 * 1024)}</x>` });
    expect(await fetchFxQuote(egress, urls, { source: "ecb", pay: "USD", funding: "EUR" })).toEqual({
      ok: false,
      code: "fx_invalid",
      detail: "too_large",
    });
  });

  it("refuses a manual source, a same-currency pair and an ECB cross pair without any request", async () => {
    const before = fx.state().requests.length;
    expect(await fetchFxQuote(egress, urls, { source: "manual", pay: "USD", funding: "EUR" })).toEqual({
      ok: false,
      code: "manual_source",
    });
    expect(await fetchFxQuote(egress, urls, { source: "airwallex", pay: "EUR", funding: "EUR" })).toEqual({
      ok: false,
      code: "fx_pair_unsupported",
    });
    expect(await fetchFxQuote(egress, urls, { source: "ecb", pay: "USD", funding: "GBP" })).toEqual({
      ok: false,
      code: "fx_pair_unsupported",
    });
    expect(fx.state().requests.length).toBe(before);
  });

  it("is refused by the guard for a private or metadata address: fx_unavailable", async () => {
    const metadata = { airwallex: "https://169.254.169.254/fx", ecb: "https://10.0.0.5/ecb.xml" };
    expect(await fetchFxQuote(egress, metadata, { source: "airwallex", pay: "USD", funding: "EUR" })).toEqual(
      {
        ok: false,
        code: "fx_unavailable",
        detail: "private_address",
      },
    );
    expect(await fetchFxQuote(egress, metadata, { source: "ecb", pay: "USD", funding: "EUR" })).toEqual({
      ok: false,
      code: "fx_unavailable",
      detail: "private_address",
    });
  });

  it("requires https for a host that is not a test host", async () => {
    const plain = { airwallex: "http://rates.example.com/fx", ecb: "http://rates.example.com/ecb.xml" };
    expect(await fetchFxQuote(egress, plain, { source: "airwallex", pay: "USD", funding: "EUR" })).toEqual({
      ok: false,
      code: "fx_unavailable",
      detail: "https_required",
    });
  });
});
