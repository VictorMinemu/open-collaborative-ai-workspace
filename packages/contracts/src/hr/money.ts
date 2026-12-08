import { z } from "zod";
import { Id, IsoDateTime } from "../common";

/**
 * Phase 07.19 (D-21, D-40, ADR-0054): HR money is integer minor units with a currency. Amounts are JS safe integers in
 * the database (`bigint` mode `number`) and in JSON; rates, quantities and percents are decimal strings. BigInt never
 * leaves this file: every product of an amount and a rational is computed exactly and rounded ONCE, half away from
 * zero (half-up for pay, symmetric for deductions). Formatting uses integer math and fixed en-US grouping, so the
 * engine's breakdowns, the cards, the agent's answers and the panel match byte for byte. Never a float, never `Intl`,
 * never a sum across currencies.
 */

/** Closed ISO 4217 minor-unit table; extended on demand. */
export const HR_CURRENCIES = Object.freeze({
  EUR: 2,
  USD: 2,
  GBP: 2,
  CHF: 2,
  MXN: 2,
  COP: 2,
  ARS: 2,
  BRL: 2,
  PEN: 2,
  UYU: 2,
  CLP: 0,
  JPY: 0,
} as const);

type HrCurrencyCode = keyof typeof HR_CURRENCIES;

export const HrCurrency = z.enum(Object.keys(HR_CURRENCIES) as [HrCurrencyCode, ...HrCurrencyCode[]]);
export type HrCurrency = z.infer<typeof HrCurrency>;

/** Where a rate comes from (D-07): Airwallex live rate, ECB reference rate, or a manager's manual rate. */
export const HrFxSource = z.enum(["airwallex", "ecb", "manual"]);
export type HrFxSource = z.infer<typeof HrFxSource>;

/** An amount in minor units of its currency (cents for EUR/USD, units for CLP/JPY). May be negative. */
export const AmountMinor = z
  .number()
  .int()
  .refine(Number.isSafeInteger, { message: "must be a safe integer amount in minor units" });
export type AmountMinor = z.infer<typeof AmountMinor>;

/** A rate: up to 9 integer digits and 12 decimals, never negative. */
export const DecimalString = z
  .string()
  .regex(/^\d{1,9}(\.\d{1,12})?$/, "must be a decimal number like 1.087015");
export type DecimalString = z.infer<typeof DecimalString>;

/** A quantity (days, hours, units, km): up to 6 integer digits and 2 decimals. */
export const QuantityString = z.string().regex(/^\d{1,6}(\.\d{1,2})?$/, "must be a quantity like 22 or 7.5");
export type QuantityString = z.infer<typeof QuantityString>;

/** A percent (commission, FX deviation threshold): up to 3 integer digits and 4 decimals. */
export const PercentString = z.string().regex(/^\d{1,3}(\.\d{1,4})?$/, "must be a percent like 0.5");
export type PercentString = z.infer<typeof PercentString>;

const RATIONAL_RE = /^(\d{1,30})(?:\.(\d{1,30}))?$/;
const AMOUNT_RE = /^(-?)(\d{1,20})(?:\.(\d{1,20}))?$/;
const SAFE_MAX = BigInt(Number.MAX_SAFE_INTEGER);

function toSafeNumber(value: bigint): number {
  if (value > SAFE_MAX || value < -SAFE_MAX) throw new RangeError("amount_overflow");
  return Number(value);
}

function assertSafeAmount(amountMinor: number): void {
  if (!Number.isSafeInteger(amountMinor)) throw new RangeError("invalid_amount");
}

/** A plain non-negative decimal string as an exact fraction over a power of ten (`"1.087015"` → 1087015 / 10^6). */
export function parseRational(decimal: string): { num: bigint; den: bigint } {
  const match = RATIONAL_RE.exec(decimal);
  if (!match) throw new RangeError("invalid_decimal");
  const whole = match[1] ?? "0";
  const fraction = match[2] ?? "";
  return { num: BigInt(whole + fraction), den: 10n ** BigInt(fraction.length) };
}

/** `num / den` rounded half away from zero to a safe integer. Throws `amount_overflow` past the safe range. */
export function roundRational(num: bigint, den: bigint): number {
  if (den === 0n) throw new RangeError("division_by_zero");
  const n = den < 0n ? -num : num;
  const d = den < 0n ? -den : den;
  const q = n / d; // BigInt division truncates toward zero
  const r = n % d;
  const twice = (r < 0n ? -r : r) * 2n;
  return toSafeNumber(twice >= d ? q + (n < 0n ? -1n : 1n) : q);
}

/** `a × num / den` computed exactly and rounded once, half away from zero. */
export function mulDivRound(a: number, num: bigint, den: bigint): number {
  assertSafeAmount(a);
  return roundRational(BigInt(a) * num, den);
}

/** Parses a typed amount (`"1240"`, `"1240.50"`, `"-25.00"`) into minor units; no grouping, no more decimals than the currency has. */
export function parseAmountMinor(text: string, currency: HrCurrency): number {
  const match = AMOUNT_RE.exec(text);
  if (!match) throw new RangeError("invalid_amount");
  const decimals = HR_CURRENCIES[currency];
  const fraction = match[3] ?? "";
  if (fraction.length > decimals) throw new RangeError("invalid_amount");
  const magnitude = BigInt((match[2] ?? "0") + fraction.padEnd(decimals, "0"));
  if (magnitude > SAFE_MAX) throw new RangeError("invalid_amount");
  return toSafeNumber(match[1] === "-" ? -magnitude : magnitude);
}

function groupThousands(digits: string): string {
  let out = "";
  for (let i = 0; i < digits.length; i += 1) {
    if (i > 0 && (digits.length - i) % 3 === 0) out += ",";
    out += digits[i];
  }
  return out;
}

/** `124000, "USD"` → `"1,240.00"` (en-US grouping, integer math only). */
export function formatMinorPlain(minor: number, currency: HrCurrency): string {
  assertSafeAmount(minor);
  const decimals = HR_CURRENCIES[currency];
  const negative = minor < 0;
  const magnitude = BigInt(negative ? -minor : minor);
  const unit = 10n ** BigInt(decimals);
  const whole = groupThousands((magnitude / unit).toString());
  const text = decimals === 0 ? whole : `${whole}.${(magnitude % unit).toString().padStart(decimals, "0")}`;
  return negative ? `-${text}` : text;
}

/** `124000, "USD"` → `"1,240.00 USD"`. */
export function formatMinor(minor: number, currency: HrCurrency): string {
  return `${formatMinorPlain(minor, currency)} ${currency}`;
}

/**
 * A rate as the source gave it (PD-03): 1 `base` = `rate` `quote` (Airwallex `ccyPair` EURUSD → base EUR, quote USD).
 * Never stored inverted or rounded; converting the other way divides.
 */
export const FxQuote = z
  .strictObject({
    id: Id.nullable(),
    base: HrCurrency,
    quote: HrCurrency,
    rate: DecimalString,
    source: HrFxSource,
    rateAt: IsoDateTime,
    label: z.string().trim().min(1).max(80),
  })
  .refine((q) => q.base !== q.quote, { message: "base and quote must differ", path: ["quote"] })
  .refine((q) => parseRational(q.rate).num > 0n, { message: "rate must be positive", path: ["rate"] });
export type FxQuote = z.infer<typeof FxQuote>;

/** `"EUR/USD"`: the pair as stored (1 EUR = rate USD). */
export function fxPairLabel(quote: Pick<FxQuote, "base" | "quote">): string {
  return `${quote.base}/${quote.quote}`;
}

/**
 * Converts `amountMinor` of `from` into `to` with a stored quote: multiplies when `from` is the quote's base, divides
 * when it is the quote currency (never a rounded inverse). Minor units are rescaled inside the exact rational and the
 * result is rounded once.
 */
export function convertMinor(
  amountMinor: number,
  from: HrCurrency,
  to: HrCurrency,
  quote: Pick<FxQuote, "base" | "quote" | "rate">,
): { amountMinor: number; operation: "multiply" | "divide" } {
  assertSafeAmount(amountMinor);
  let operation: "multiply" | "divide";
  if (from === quote.base && to === quote.quote && from !== to) operation = "multiply";
  else if (from === quote.quote && to === quote.base && from !== to) operation = "divide";
  else throw new RangeError("fx_pair_mismatch");
  const rate = parseRational(quote.rate);
  if (rate.num === 0n) throw new RangeError("division_by_zero");
  let num = operation === "multiply" ? rate.num : rate.den;
  let den = operation === "multiply" ? rate.den : rate.num;
  const scale = HR_CURRENCIES[to] - HR_CURRENCIES[from];
  if (scale > 0) num *= 10n ** BigInt(scale);
  else if (scale < 0) den *= 10n ** BigInt(-scale);
  return { amountMinor: mulDivRound(amountMinor, num, den), operation };
}

/** Amounts per currency (partial). Never a sum across currencies. */
export const Totals = z.partialRecord(HrCurrency, AmountMinor);
export type Totals = z.infer<typeof Totals>;

/** A new `Totals` with `amountMinor` added under `currency`; throws `amount_overflow` past the safe range. */
export function addToTotals(totals: Totals, currency: HrCurrency, amountMinor: number): Totals {
  assertSafeAmount(amountMinor);
  const sum = (totals[currency] ?? 0) + amountMinor;
  if (!Number.isSafeInteger(sum)) throw new RangeError("amount_overflow");
  return { ...totals, [currency]: sum };
}
