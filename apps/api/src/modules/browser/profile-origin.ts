import { canonicalSignInOrigin, SIGN_IN_MAX_DAYS } from "@ocw/contracts";
import { badRequest } from "../../lib/errors";

/** Compare the full HTTPS authority of a navigation, before any pathname, query or fragment. */
export function matchesSignInOrigin(expected: string, location: string) {
  if (!URL.canParse(location) || canonicalSignInOrigin(expected) !== expected) return false;
  const authority = /^https:\/\/[^/?#]+/iu.exec(location)?.[0];
  return (
    !!authority && canonicalSignInOrigin(authority) === expected && new URL(location).origin === expected
  );
}

const DAY = 86400000;
export function profileDeadline(now: number, requested: string, maxDays: number) {
  const deadline = Date.parse(requested);
  if (
    !Number.isFinite(now) ||
    !Number.isFinite(deadline) ||
    deadline <= now ||
    deadline > now + DAY * SIGN_IN_MAX_DAYS ||
    !Number.isInteger(maxDays) ||
    maxDays < 1 ||
    maxDays > SIGN_IN_MAX_DAYS
  )
    throw badRequest("Choose an expiration within the allowed period.", "signin_expiry");
  return new Date(Math.min(deadline, now + DAY * maxDays)).toISOString();
}
export function effectiveProfileExpiry(issuedAt: string, expiresAt: string, days: number) {
  return new Date(
    Math.min(Date.parse(issuedAt) + DAY * Math.min(days, SIGN_IN_MAX_DAYS), Date.parse(expiresAt)),
  ).toISOString();
}
