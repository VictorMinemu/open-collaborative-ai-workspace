import type { ModelPrice } from "@ocw/contracts";
import { canonicalHash } from "../../lib/canonical-json";
import { isIssuedBound, type PulseBound, type PulseUnits } from "../model-gateway";

// One dollar per million tokens is one microdollar per token. Decimal rates come
// from the versioned table. Round up each chargeable component before summing.
function component(units: number, rate: number) {
  if (!Number.isSafeInteger(units) || units < 0 || !Number.isFinite(rate) || rate < 0) return null;
  const decimal = String(rate);
  if (!/^\d+(?:\.\d{1,12})?$/.test(decimal)) return null;
  const [, fraction = ""] = decimal.split(".");
  const divisor = 10n ** BigInt(fraction.length);
  return (BigInt(units) * BigInt(decimal.replace(".", "")) + divisor - 1n) / divisor;
}
export function pricedMicros(price: ModelPrice, usage: PulseUnits): number | null {
  let total = 0n;
  for (const [units, rate] of [
    [usage.uncached, price.inputPerMTokUsd],
    [usage.cached, price.cachedInputPerMTokUsd ?? price.inputPerMTokUsd],
    [usage.output, price.outputPerMTokUsd],
    [usage.reasoning, price.outputPerMTokUsd],
  ] as const) {
    const cost = component(units, rate);
    if (cost === null) return null;
    total += cost;
  }
  return total > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(total);
}

export const pulseMeterHash = (bound: Pick<PulseBound, "modelRevision" | "priceRevision">) =>
  canonicalHash({ model: bound.modelRevision, price: bound.priceRevision });
export type PulseQuote =
  | { ok: true; priceRevision: string; modelRevision: string; maximumMicros: number }
  | { ok: false; reason: "limit" | "unknown_cost" };
export function quotePulse(
  bound: PulseBound | null,
  available: number,
  now: Date,
  priceRevision?: string,
): PulseQuote {
  const unknown = { ok: false, reason: "unknown_cost" } as const;
  if (
    !bound ||
    !isIssuedBound(bound) ||
    bound.retries !== 0 ||
    bound.auxiliaryCalls !== 0 ||
    !(now.getTime() < bound.expires) ||
    (priceRevision !== undefined && priceRevision !== bound.priceRevision)
  )
    return unknown;
  const maximumMicros = pricedMicros(bound.price, bound.maximum);
  if (maximumMicros === null || maximumMicros <= 0) return unknown;
  if (!Number.isSafeInteger(available) || available < maximumMicros) return { ok: false, reason: "limit" };
  return { ok: true, maximumMicros, modelRevision: bound.modelRevision, priceRevision: bound.priceRevision };
}
