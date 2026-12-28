import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { opaque } from "./credentials";

// Phase 34 security fix: a pairing-code request makes WhatsApp send a pairing notification to the number typed, so it
// can be abused to harass someone or to phish with pairing codes. Three limits besides the route's own per-member rate
// limit, all in Redis with a TTL: a cooldown per member that `/pair/cancel` never resets, a cap on the distinct numbers
// one member tries in a day, and an organization-wide window. Numbers are counted only as a keyed HMAC bound to the
// organization and the member (`opaque`), so the store never holds a number and digests do not correlate across members.

export const PAIR_CODE_LIMITS = {
  /** The route's rate limit: requests per member per window (counted whatever the answer). */
  perUser: 5,
  windowSeconds: 600,
  /** After an accepted pairing-code request, the member waits this long; cancelling does not reset it. */
  cooldownSeconds: 60,
  /** Distinct numbers one member may try in 24 hours. */
  numbersPerDay: 3,
  /** Accepted pairing-code requests per organization per window. */
  perOrg: 30,
} as const;

export function pairLimitKeys(organizationId: string, userId: string) {
  return {
    cooldown: `ocw:wa-pair:cooldown:${organizationId}:${userId}`,
    numbers: `ocw:wa-pair:numbers:${organizationId}:${userId}`,
    org: `ocw:wa-pair:org:${organizationId}`,
  };
}

// Checks first, then records, atomically: a refused request leaves the cooldown and the numbers untouched.
const ADMIT = `
if redis.call('exists', KEYS[1]) == 1 then return 'cooldown' end
if redis.call('sismember', KEYS[2], ARGV[1]) == 0 and redis.call('scard', KEYS[2]) >= tonumber(ARGV[3]) then
  return 'numbers'
end
local n = redis.call('incr', KEYS[3])
if n == 1 then redis.call('expire', KEYS[3], ARGV[5]) end
if n > tonumber(ARGV[4]) then return 'org' end
redis.call('set', KEYS[1], '1', 'EX', ARGV[2])
redis.call('sadd', KEYS[2], ARGV[1])
redis.call('expire', KEYS[2], 86400, 'NX')
return 'ok'`;

const REFUSED = {
  cooldown: ["pair_cooldown", "Wait a minute before asking for another code."],
  numbers: ["pair_numbers_limit", "You tried too many numbers today. Try again tomorrow."],
  org: ["pair_org_limit", "Too many pairing codes were requested here. Try again later."],
} as const;
const unavailable = () =>
  new HttpError(503, "pairing_unavailable", "Pairing by code is unavailable right now. Try again later.");

/** Admits one pairing-code request of `userId` for `phone`, or throws a fixed 429 (503 without Redis: fail closed). */
export async function admitPairCode(core: Core, organizationId: string, userId: string, phone: string) {
  const keys = pairLimitKeys(organizationId, userId);
  const digest = opaque(core, "pair-number", organizationId, userId, phone);
  const L = PAIR_CODE_LIMITS;
  let verdict: unknown;
  try {
    verdict = await core.bus.pub.eval(ADMIT, {
      keys: [keys.cooldown, keys.numbers, keys.org],
      arguments: [
        digest,
        String(L.cooldownSeconds),
        String(L.numbersPerDay),
        String(L.perOrg),
        String(L.windowSeconds),
      ],
    });
  } catch {
    throw unavailable();
  }
  if (verdict === "ok") return;
  if (verdict !== "cooldown" && verdict !== "numbers" && verdict !== "org") throw unavailable();
  const [code, message] = REFUSED[verdict];
  throw new HttpError(429, code, message);
}
