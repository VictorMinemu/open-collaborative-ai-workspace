import { describe, expect, it } from "vitest";
import { FX_MAX_BODY_CHARS, FX_SOURCE_URLS, parseAirwallexLiveRate, parseEcbDaily } from "./fx";
import { FxQuote } from "./money";

/** The live answers probed on 2026-12-07 (research Pattern 10), with the plan's sample rate. */
const AIRWALLEX = {
  rateDate: 1796662020000,
  source: "AWX",
  sellCcy: "USD",
  buyCcy: "EUR",
  ccyPair: "EURUSD",
  rate: 1.087015,
};
const airwallex = (over: Record<string, unknown> = {}) => JSON.stringify({ ...AIRWALLEX, ...over });

const ECB_SINGLE = `<?xml version="1.0" encoding="UTF-8"?>
<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref">
\t<gesmes:subject>Reference rates</gesmes:subject>
\t<gesmes:Sender>
\t\t<gesmes:name>European Central Bank</gesmes:name>
\t</gesmes:Sender>
\t<Cube>
\t\t<Cube time='2026-12-07'>
\t\t\t<Cube currency='USD' rate='1.0865'/>
\t\t\t<Cube currency='JPY' rate='163.42'/>
\t\t\t<Cube currency='GBP' rate='0.83125'/>
\t\t</Cube>
\t</Cube>
</gesmes:Envelope>`;
const ECB_DOUBLE = ECB_SINGLE.replaceAll("'", '"');

describe("FX_SOURCE_URLS", () => {
  it("names only the two public read-only sources (external API coverage decision)", () => {
    expect(FX_SOURCE_URLS).toEqual({
      airwallex: "https://www.airwallex.com/api/fx/fxRate/liveRate",
      ecb: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
    });
  });
});

describe("parseAirwallexLiveRate", () => {
  it("reads the live sample as 1 EUR = 1.087015 USD at rateDate", () => {
    const parsed = parseAirwallexLiveRate(airwallex());
    expect(parsed).toEqual({
      ok: true,
      quote: {
        base: "EUR",
        quote: "USD",
        rate: "1.087015",
        source: "airwallex",
        rateAt: new Date(1796662020000).toISOString(),
      },
    });
    if (!parsed.ok) throw new Error("unreachable");
    // The result fits the stored FxQuote once an id and a label are added.
    expect(FxQuote.safeParse({ ...parsed.quote, id: null, label: "Airwallex" }).success).toBe(true);
  });

  it("takes the base from ccyPair, whichever way round it names sell and buy", () => {
    const parsed = parseAirwallexLiveRate(airwallex({ ccyPair: "USDEUR", rate: 0.92 }));
    expect(parsed).toMatchObject({ ok: true, quote: { base: "USD", quote: "EUR", rate: "0.92" } });
  });

  it("keeps String(rate) as the stored decimal, never rounded", () => {
    const parsed = parseAirwallexLiveRate(airwallex({ rate: 1.086766123456 }));
    expect(parsed).toMatchObject({ ok: true, quote: { rate: "1.086766123456" } });
  });

  it.each([
    ["zero", { rate: 0 }, "rate_invalid"],
    ["negative", { rate: -1 }, "rate_invalid"],
    ["exponent", { rate: 1e-7 }, "rate_invalid"],
    ["huge exponent", { rate: 1e21 }, "rate_invalid"],
    ["more than 12 decimals", { rate: 1.0870151234567 }, "rate_invalid"],
    ["a string rate", { rate: "1.087015" }, "invalid_shape"],
    ["a pair that is not sell/buy", { ccyPair: "EURGBP" }, "pair_mismatch"],
    ["a lowercase pair", { ccyPair: "eurusd" }, "invalid_shape"],
    ["the same currency twice", { sellCcy: "EUR", buyCcy: "EUR", ccyPair: "EUREUR" }, "pair_mismatch"],
    ["an unsupported currency", { sellCcy: "XAU", ccyPair: "EURXAU" }, "invalid_shape"],
    ["extra nesting", { data: { rate: 1.2 } }, "invalid_shape"],
    ["a missing field", { rateDate: undefined }, "invalid_shape"],
    ["a non-integer date", { rateDate: 1.5 }, "invalid_shape"],
  ])("refuses %s", (_name, over, code) => {
    expect(parseAirwallexLiveRate(airwallex(over))).toEqual({ ok: false, code });
  });

  it("refuses a body that is not JSON, an array or nested under another key", () => {
    expect(parseAirwallexLiveRate("<html>busy</html>")).toEqual({ ok: false, code: "invalid_json" });
    expect(parseAirwallexLiveRate(JSON.stringify([AIRWALLEX]))).toEqual({ ok: false, code: "invalid_shape" });
    expect(parseAirwallexLiveRate(JSON.stringify({ data: AIRWALLEX }))).toEqual({
      ok: false,
      code: "invalid_shape",
    });
  });

  it("refuses an oversized body before parsing it", () => {
    const padded = `${airwallex()}${" ".repeat(FX_MAX_BODY_CHARS)}`;
    expect(parseAirwallexLiveRate(padded)).toEqual({ ok: false, code: "too_large" });
  });
});

describe("parseEcbDaily", () => {
  it.each([
    ["single", ECB_SINGLE],
    ["double", ECB_DOUBLE],
  ])("reads the daily file with %s quotes as 1 EUR = 1.0865 USD on the reference day", (_q, xml) => {
    expect(parseEcbDaily(xml, "USD")).toEqual({
      ok: true,
      quote: { base: "EUR", quote: "USD", rate: "1.0865", source: "ecb", rateAt: "2026-12-07T00:00:00Z" },
    });
  });

  it("finds any listed currency", () => {
    expect(parseEcbDaily(ECB_SINGLE, "GBP")).toMatchObject({
      ok: true,
      quote: { quote: "GBP", rate: "0.83125" },
    });
  });

  it("refuses a currency the file does not list", () => {
    const withoutJpy = ECB_SINGLE.replace("\t\t\t<Cube currency='JPY' rate='163.42'/>\n", "");
    expect(parseEcbDaily(withoutJpy, "JPY")).toEqual({ ok: false, code: "currency_missing" });
  });

  it("refuses EUR itself (the ECB base)", () => {
    expect(parseEcbDaily(ECB_SINGLE, "EUR")).toEqual({ ok: false, code: "pair_mismatch" });
  });

  it("refuses a missing or impossible reference day and two days in one file", () => {
    expect(parseEcbDaily(ECB_SINGLE.replace("time='2026-12-07'", ""), "USD")).toEqual({
      ok: false,
      code: "date_invalid",
    });
    expect(parseEcbDaily(ECB_SINGLE.replace("2026-12-07", "2026-02-30"), "USD")).toEqual({
      ok: false,
      code: "date_invalid",
    });
    const twoDays = ECB_SINGLE.replace(
      "<Cube time='2026-12-07'>",
      "<Cube time='2026-12-07'><Cube time='2026-12-04'>",
    );
    expect(parseEcbDaily(twoDays, "USD")).toEqual({ ok: false, code: "invalid_shape" });
  });

  it.each([
    ["zero", "0"],
    ["negative", "-1.0865"],
    ["exponent", "1e-7"],
    ["too many decimals", "1.0865000000001"],
  ])("refuses a %s rate", (_name, rate) => {
    expect(parseEcbDaily(ECB_SINGLE.replace("rate='1.0865'", `rate='${rate}'`), "USD")).toEqual({
      ok: false,
      code: "rate_invalid",
    });
  });

  it("refuses a 70 KB body before scanning", () => {
    const big = ECB_SINGLE.replace("<Cube>", `<Cube>${" ".repeat(70 * 1024)}`);
    expect(parseEcbDaily(big, "USD")).toEqual({ ok: false, code: "too_large" });
  });
});
