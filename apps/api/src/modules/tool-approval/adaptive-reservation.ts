import { ADAPTIVE_LIMITS, type AdaptiveStatus } from "@ocw/contracts";

/** The metric is just one fact. Even a perfect series cannot authorize a call. */
export function canReserveRead(check: {
  now: number;
  mode: AdaptiveStatus["state"];
  eligible: boolean;
  expires: number;
  activeSigner: boolean;
  remaining: number;
  unresolved: boolean;
  matching: boolean;
  inTurn: boolean;
  offered: boolean;
}) {
  return (
    check.mode === "active" &&
    check.eligible &&
    check.activeSigner &&
    Number.isSafeInteger(check.expires) &&
    check.expires > check.now &&
    check.remaining > 0 &&
    !check.unresolved &&
    check.matching &&
    check.inTurn &&
    check.offered
  );
}

export function adaptiveDeadline(now: number, expires: number, adapterMs: number) {
  if (![now, expires, adapterMs].every(Number.isSafeInteger) || adapterMs < 1 || expires <= now) return null;
  return Math.min(expires, now + adapterMs, now + ADAPTIVE_LIMITS.claimSeconds * 1000);
}
