import {
  FX_SOURCE_URLS,
  type FxParseCode,
  type FxParseResult,
  type HrCurrency,
  type HrFxSource,
  type ParsedFxQuote,
  parseAirwallexLiveRate,
  parseEcbDaily,
} from "@ocw/contracts";
import type { Env } from "../../config/env";
import { type Egress, EgressRefusedError, readCapped } from "../../lib/egress";

/**
 * Phase 07.19 (D-07, D-12, HRC-05): one read of a public FX source, only through the egress guard (https, IP-pinned,
 * private and metadata addresses refused, no redirects, capped in bytes and time).
 *
 * External API coverage decision: exactly two read-only, unauthenticated reads are used — Airwallex
 * `GET /api/fx/fxRate/liveRate?sellCcy&buyCcy` (undocumented, verified live 2026-12-07) and the ECB daily reference
 * XML — plus `manual`, which never fetches. Nothing else of either API is in scope.
 *
 * A failure is never turned into a rate: the caller gets a code (`fx_unavailable` when the source could not be read,
 * `fx_invalid` when it answered something that is not a quote for the pair asked) and asks the payer instead. Storing,
 * freezing and the deviation check live in the month (plan 11).
 */

export const FX_FETCH_MAX_BYTES = 65_536;
export const FX_FETCH_TIMEOUT_MS = 10_000;

/** Where each source is read: `FX_SOURCE_URLS` in production, the fake FX in tests (see `fxSourceUrls`). */
export interface FxSourceUrls {
  airwallex: string;
  ecb: string;
}

/** The real public URLs unless the test-only overrides are set (refused in production by `loadEnv`). */
export function fxSourceUrls(env: Pick<Env, "OCW_HR_FX_AIRWALLEX_URL" | "OCW_HR_FX_ECB_URL">): FxSourceUrls {
  return {
    airwallex: env.OCW_HR_FX_AIRWALLEX_URL ?? FX_SOURCE_URLS.airwallex,
    ecb: env.OCW_HR_FX_ECB_URL ?? FX_SOURCE_URLS.ecb,
  };
}

export interface FxQuoteRequest {
  source: HrFxSource;
  /** The route's pay currency (Airwallex `sellCcy`). */
  pay: HrCurrency;
  /** The route's funding currency (Airwallex `buyCcy`). */
  funding: HrCurrency;
}

export type FxFetchResult =
  | { ok: true; quote: ParsedFxQuote; payload: string }
  | { ok: false; code: "manual_source" | "fx_pair_unsupported" }
  | { ok: false; code: "fx_unavailable"; detail: string }
  | { ok: false; code: "fx_invalid"; detail: FxParseCode };

const ACCEPT = { airwallex: "application/json", ecb: "application/xml, text/xml" } as const;

function samePair(quote: ParsedFxQuote, request: FxQuoteRequest): boolean {
  return (
    (quote.base === request.pay && quote.quote === request.funding) ||
    (quote.base === request.funding && quote.quote === request.pay)
  );
}

/** Reads one quote for the pair `pay`/`funding` from `source`; never throws for a source failure. */
export async function fetchFxQuote(
  egress: Egress,
  urls: FxSourceUrls,
  request: FxQuoteRequest,
): Promise<FxFetchResult> {
  const { source, pay, funding } = request;
  if (source === "manual") return { ok: false, code: "manual_source" };
  if (pay === funding) return { ok: false, code: "fx_pair_unsupported" };

  let url: URL;
  let parse: (text: string) => FxParseResult;
  if (source === "airwallex") {
    url = new URL(urls.airwallex);
    url.searchParams.set("sellCcy", pay);
    url.searchParams.set("buyCcy", funding);
    parse = parseAirwallexLiveRate;
  } else {
    // The ECB publishes 1 EUR = rate X only: one side of the pair must be EUR.
    if (pay !== "EUR" && funding !== "EUR") return { ok: false, code: "fx_pair_unsupported" };
    const other = pay === "EUR" ? funding : pay;
    url = new URL(urls.ecb);
    parse = (text) => parseEcbDaily(text, other);
  }

  let text: string;
  try {
    const res = await egress.fetch(
      url,
      { method: "GET", headers: { accept: ACCEPT[source] } },
      { maxBytes: FX_FETCH_MAX_BYTES, timeoutMs: FX_FETCH_TIMEOUT_MS },
    );
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, code: "fx_unavailable", detail: `status_${res.status}` };
    }
    const body = await readCapped(res, FX_FETCH_MAX_BYTES);
    if (body.truncated) return { ok: false, code: "fx_invalid", detail: "too_large" };
    text = body.text;
  } catch (err) {
    return {
      ok: false,
      code: "fx_unavailable",
      detail: err instanceof EgressRefusedError ? err.code : "network_error",
    };
  }

  const parsed = parse(text);
  if (!parsed.ok) return { ok: false, code: "fx_invalid", detail: parsed.code };
  if (!samePair(parsed.quote, request)) return { ok: false, code: "fx_invalid", detail: "pair_mismatch" };
  return { ok: true, quote: parsed.quote, payload: text };
}
