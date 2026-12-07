import { z } from "zod";
import { DecimalString, type FxQuote, HrCurrency, parseRational } from "./money";

/**
 * Phase 07.19 (D-07, PD-03, PD-25): the two public FX sources as pure parsers. External API coverage decision: only
 * Airwallex's public live rate (`GET /api/fx/fxRate/liveRate?sellCcy&buyCcy`, JSON) and the ECB daily reference rates
 * (`eurofxref-daily.xml`) are read, read-only and unauthenticated; the third source is a manager's `manual` rate. No
 * other endpoint of either API is in scope. A parser never guesses: an answer that does not match the verified shape
 * exactly is refused with a code, and the caller asks the payer for the rate instead.
 */

/** The real source URLs; tests override them through test-only env that production refuses. */
export const FX_SOURCE_URLS = Object.freeze({
  airwallex: "https://www.airwallex.com/api/fx/fxRate/liveRate",
  ecb: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
} as const);

/** Bodies longer than this are refused before parsing (the fetch caps the bytes at the same size). */
export const FX_MAX_BODY_CHARS = 64 * 1024;

export type FxParseCode =
  | "too_large"
  | "invalid_json"
  | "invalid_shape"
  | "pair_mismatch"
  | "rate_invalid"
  | "date_invalid"
  | "currency_missing";

/** A parsed quote: what the source said, before it is stored (id) and labelled. */
export type ParsedFxQuote = Omit<FxQuote, "id" | "label">;

export type FxParseResult = { ok: true; quote: ParsedFxQuote } | { ok: false; code: FxParseCode };

const refuse = (code: FxParseCode): FxParseResult => ({ ok: false, code });

/** A positive plain decimal within the stored precision; anything else (exponent, sign, 13+ decimals) is null. */
function storedRate(text: string): string | null {
  if (!DecimalString.safeParse(text).success) return null;
  return parseRational(text).num > 0n ? text : null;
}

/** The fields verified on the live answer (2026-12-07); anything else, or any nesting, is refused. */
const AirwallexLiveRate = z.strictObject({
  rateDate: z.number().int().positive().max(8_640_000_000_000_000),
  source: z.string().min(1).max(32),
  sellCcy: HrCurrency,
  buyCcy: HrCurrency,
  ccyPair: z.string().regex(/^[A-Z]{6}$/),
  rate: z.number().finite(),
});

/**
 * `{"rateDate":<ms>,"source":"AWX","sellCcy":"USD","buyCcy":"EUR","ccyPair":"EURUSD","rate":1.087015}` → 1 EUR =
 * 1.087015 USD at rateDate. `ccyPair` names the base first and must be `sellCcy+buyCcy` or `buyCcy+sellCcy`. The JSON
 * number is kept as `String(rate)` (shortest round trip), never rounded: a rate it cannot write as a plain decimal of
 * at most 12 decimals is refused.
 */
export function parseAirwallexLiveRate(text: string): FxParseResult {
  if (text.length > FX_MAX_BODY_CHARS) return refuse("too_large");
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return refuse("invalid_json");
  }
  const parsed = AirwallexLiveRate.safeParse(json);
  if (!parsed.success) return refuse("invalid_shape");
  const { rateDate, sellCcy, buyCcy, ccyPair, rate } = parsed.data;
  if (sellCcy === buyCcy) return refuse("pair_mismatch");
  if (ccyPair !== `${sellCcy}${buyCcy}` && ccyPair !== `${buyCcy}${sellCcy}`) return refuse("pair_mismatch");
  const base = HrCurrency.parse(ccyPair.slice(0, 3));
  const quote = HrCurrency.parse(ccyPair.slice(3));
  const stored = storedRate(String(rate));
  if (!stored) return refuse("rate_invalid");
  return {
    ok: true,
    quote: { base, quote, rate: stored, source: "airwallex", rateAt: new Date(rateDate).toISOString() },
  };
}

// Bounded patterns over the ECB file: no nested quantifiers, every repeat capped, either quote style.
const ECB_TIME_RE = /<Cube\s{1,8}time=(['"])(\d{4}-\d{2}-\d{2})\1\s{0,8}>/g;
const ECB_RATE_RE = /<Cube\s{1,8}currency=(['"])([A-Z]{3})\1\s{1,8}rate=(['"])([^'"<>]{1,40})\3\s{0,8}\/>/g;

function isRealDay(day: string): boolean {
  const d = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === day;
}

/**
 * The ECB daily file (`<Cube time='2026-12-07'>` … `<Cube currency='USD' rate='1.0865'/>`) → 1 EUR = 1.0865 USD on
 * the reference day (00:00 UTC). One reference day per file; EUR itself, a missing currency or a malformed rate is
 * refused.
 */
export function parseEcbDaily(xml: string, currency: HrCurrency): FxParseResult {
  if (xml.length > FX_MAX_BODY_CHARS) return refuse("too_large");
  if (currency === "EUR") return refuse("pair_mismatch");
  const days = [...xml.matchAll(ECB_TIME_RE)];
  if (days.length > 1) return refuse("invalid_shape");
  const day = days[0]?.[2];
  if (!day || !isRealDay(day)) return refuse("date_invalid");
  let found: string | null = null;
  for (const match of xml.matchAll(ECB_RATE_RE)) {
    if (match[2] !== currency) continue;
    if (found !== null) return refuse("invalid_shape");
    found = match[4] ?? "";
  }
  if (found === null) return refuse("currency_missing");
  const stored = storedRate(found);
  if (!stored) return refuse("rate_invalid");
  return {
    ok: true,
    quote: { base: "EUR", quote: currency, rate: stored, source: "ecb", rateAt: `${day}T00:00:00Z` },
  };
}
