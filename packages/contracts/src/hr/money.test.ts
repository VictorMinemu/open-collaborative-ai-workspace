import { describe, expect, it } from "vitest";
import {
  AmountMinor,
  addToTotals,
  convertMinor,
  DecimalString,
  type FxQuote,
  FxQuote as FxQuoteSchema,
  formatMinor,
  formatMinorPlain,
  fxPairLabel,
  HR_CURRENCIES,
  HrCurrency,
  mulDivRound,
  PercentString,
  parseAmountMinor,
  parseRational,
  QuantityString,
  roundRational,
  type Totals,
} from "./money";

const EURUSD: FxQuote = {
  id: null,
  base: "EUR",
  quote: "USD",
  rate: "1.087015",
  source: "airwallex",
  rateAt: "2026-01-24T09:00:00.000Z",
  label: "Airwallex 24 Jan 09:00",
};

describe("currency table", () => {
  it("is the closed ISO 4217 minor-unit table and the enum lists exactly its keys", () => {
    expect(HR_CURRENCIES.USD).toBe(2);
    expect(HR_CURRENCIES.EUR).toBe(2);
    expect(HR_CURRENCIES.CLP).toBe(0);
    expect(HR_CURRENCIES.JPY).toBe(0);
    expect(Object.isFrozen(HR_CURRENCIES)).toBe(true);
    expect([...HrCurrency.options].sort()).toEqual(Object.keys(HR_CURRENCIES).sort());
    expect(HrCurrency.safeParse("XXX").success).toBe(false);
  });
});

describe("scalar schemas", () => {
  it("AmountMinor takes safe integers only, negatives included", () => {
    expect(AmountMinor.safeParse(-2500).success).toBe(true);
    expect(AmountMinor.safeParse(1.5).success).toBe(false);
    expect(AmountMinor.safeParse(Number.MAX_SAFE_INTEGER + 1).success).toBe(false);
    expect(AmountMinor.safeParse("100").success).toBe(false);
  });

  it("decimal, quantity and percent strings follow their bounds", () => {
    expect(DecimalString.safeParse("1.087015").success).toBe(true);
    expect(DecimalString.safeParse("1.0870150000001").success).toBe(false);
    expect(DecimalString.safeParse("-1").success).toBe(false);
    expect(QuantityString.safeParse("22.5").success).toBe(true);
    expect(QuantityString.safeParse("1.234").success).toBe(false);
    expect(PercentString.safeParse("0.5").success).toBe(true);
    expect(PercentString.safeParse("0.5000001").success).toBe(false);
  });
});

describe("formatMinor", () => {
  it.each([
    [124000, "USD", "1,240.00 USD"],
    [0, "EUR", "0.00 EUR"],
    [-2500, "EUR", "-25.00 EUR"],
    [150000, "CLP", "150,000 CLP"],
    [5, "USD", "0.05 USD"],
    [-5, "USD", "-0.05 USD"],
    [123456789012, "EUR", "1,234,567,890.12 EUR"],
    [Number.MAX_SAFE_INTEGER, "JPY", "9,007,199,254,740,991 JPY"],
  ] as const)("formats %d %s as %s", (minor, currency, text) => {
    expect(formatMinor(minor, currency)).toBe(text);
  });

  it("formatMinorPlain leaves the currency out", () => {
    expect(formatMinorPlain(300, "USD")).toBe("3.00");
    expect(formatMinorPlain(-100000, "EUR")).toBe("-1,000.00");
  });

  it("refuses a non-integer amount", () => {
    expect(() => formatMinor(1.5, "USD")).toThrow(RangeError);
  });
});

describe("parseAmountMinor", () => {
  it.each([
    ["1240", "USD", 124000],
    ["1240.5", "USD", 124050],
    ["1240.50", "USD", 124050],
    ["0.05", "USD", 5],
    ["-25.00", "EUR", -2500],
    ["12", "CLP", 12],
  ] as const)("parses %s %s as %d", (text, currency, minor) => {
    expect(parseAmountMinor(text, currency)).toBe(minor);
  });

  it.each([
    ["1,240.50", "USD"],
    ["1.005", "USD"],
    ["12.0", "CLP"],
    ["", "USD"],
    ["1.", "USD"],
    [".5", "USD"],
    ["1e3", "USD"],
    ["abc", "EUR"],
    ["99999999999999999", "USD"],
  ] as const)("refuses %j in %s", (text, currency) => {
    expect(() => parseAmountMinor(text, currency)).toThrow(RangeError);
  });
});

describe("parseRational", () => {
  it("keeps the digits exactly as a fraction over a power of ten", () => {
    expect(parseRational("1.087015")).toEqual({ num: 1087015n, den: 1000000n });
    expect(parseRational("5")).toEqual({ num: 5n, den: 1n });
    expect(parseRational("0.5")).toEqual({ num: 5n, den: 10n });
  });

  it("refuses anything that is not a plain non-negative decimal", () => {
    for (const bad of ["-1", "1,5", "1e3", "", ".5", "1."]) {
      expect(() => parseRational(bad)).toThrow(RangeError);
    }
  });
});

describe("mulDivRound and roundRational", () => {
  it("rounds half away from zero, symmetric for negatives", () => {
    expect(mulDivRound(5, 1n, 2n)).toBe(3);
    expect(mulDivRound(-5, 1n, 2n)).toBe(-3);
    expect(mulDivRound(4, 1n, 3n)).toBe(1);
    expect(mulDivRound(-4, 1n, 3n)).toBe(-1);
    expect(mulDivRound(5, 2n, 3n)).toBe(3);
    expect(mulDivRound(0, 7n, 3n)).toBe(0);
    expect(roundRational(-7n, 2n)).toBe(-4);
    expect(roundRational(7n, -2n)).toBe(-4);
  });

  it("throws amount_overflow past the safe integer range and refuses a zero denominator", () => {
    expect(() => mulDivRound(Number.MAX_SAFE_INTEGER, 2n, 1n)).toThrow("amount_overflow");
    expect(() => mulDivRound(1, 1n, 0n)).toThrow(RangeError);
    expect(() => mulDivRound(1.5, 1n, 1n)).toThrow(RangeError);
  });
});

describe("convertMinor", () => {
  it("divides by the stored quote when converting quote → base (never a rounded inverse)", () => {
    expect(convertMinor(826450, "USD", "EUR", EURUSD)).toEqual({ amountMinor: 760293, operation: "divide" });
  });

  it("multiplies when converting base → quote", () => {
    expect(convertMinor(100000, "EUR", "USD", EURUSD)).toEqual({
      amountMinor: 108702,
      operation: "multiply",
    });
  });

  it("scales between currencies with different minor units before the one rounding", () => {
    const usdClp: FxQuote = { ...EURUSD, base: "USD", quote: "CLP", rate: "950.25" };
    // 10.00 USD × 950.25 = 9,502.5 CLP → 9,503 CLP
    expect(convertMinor(1000, "USD", "CLP", usdClp)).toEqual({ amountMinor: 9503, operation: "multiply" });
    // 9,503 CLP ÷ 950.25 = 10.000526… USD → 10.00 USD
    expect(convertMinor(9503, "CLP", "USD", usdClp)).toEqual({ amountMinor: 1000, operation: "divide" });
  });

  it("throws for a quote that names neither or the same pair", () => {
    expect(() => convertMinor(100, "GBP", "EUR", EURUSD)).toThrow(RangeError);
    expect(() => convertMinor(100, "EUR", "EUR", EURUSD)).toThrow(RangeError);
  });

  it("labels the pair as the source gave it", () => {
    expect(fxPairLabel(EURUSD)).toBe("EUR/USD");
  });

  it("FxQuote refuses a self pair, a zero rate and an unknown key", () => {
    expect(FxQuoteSchema.safeParse(EURUSD).success).toBe(true);
    expect(FxQuoteSchema.safeParse({ ...EURUSD, quote: "EUR" }).success).toBe(false);
    expect(FxQuoteSchema.safeParse({ ...EURUSD, rate: "0" }).success).toBe(false);
    expect(FxQuoteSchema.safeParse({ ...EURUSD, extra: 1 }).success).toBe(false);
  });
});

describe("addToTotals", () => {
  it("keeps one key per currency and never adds EUR to USD", () => {
    let totals: Totals = {};
    totals = addToTotals(totals, "USD", 124000);
    totals = addToTotals(totals, "EUR", 7000);
    totals = addToTotals(totals, "USD", 91000);
    expect(totals).toEqual({ USD: 215000, EUR: 7000 });
  });

  it("does not mutate its input and throws amount_overflow", () => {
    const start: Totals = { USD: 1 };
    const next = addToTotals(start, "USD", 1);
    expect(start).toEqual({ USD: 1 });
    expect(next).toEqual({ USD: 2 });
    expect(() => addToTotals({ USD: Number.MAX_SAFE_INTEGER }, "USD", 1)).toThrow("amount_overflow");
  });
});
