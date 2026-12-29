import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { answered, RATE_LIMIT_REDIS_TIMEOUT_MS } from "../../lib/rate-limit-store";
import { opaque } from "./credentials";

// Phase 34 security fix: a pairing-code request makes WhatsApp send a pairing notification to the number typed, so it
// can be abused to harass someone or to phish with pairing codes. Besides the route's own per-member rate limit, these
// limits live in Redis with a TTL:
// - a per-member cooldown that `/pair/cancel` never resets;
// - a cap on the distinct numbers one member tries in a day;
// - a per-number cap across every member and organization, which protects the number's owner;
// - a cap on each member's accepted requests in a day;
// - an organization-wide window.
// Numbers are only ever stored as keyed HMACs (`opaque`). The member's set binds each digest to the organization and the
// member, so digests do not correlate across members. The per-number counter is keyed by a digest that no member is
// bound to, so it can count one victim across all of them. Neither ever holds a number.

export const PAIR_CODE_LIMITS = {
  /** The route's rate limit: requests per member per window (counted whatever the answer). */
  perUser: 5,
  windowSeconds: 600,
  /** After an accepted pairing-code request, the member waits this long; cancelling does not reset it. */
  cooldownSeconds: 60,
  /** Distinct numbers one member may try in 24 hours. */
  numbersPerDay: 3,
  /** Accepted requests for one number in 24 hours, whoever asks. */
  perTargetDay: 3,
  /** Accepted requests per member in 24 hours, whether or not the number was tried before. */
  perMemberDay: 6,
  /** Accepted pairing-code requests per organization per window. */
  perOrg: 30,
} as const;
/**
 * Phase 34 review WR-03: QR pairing (`POST /me/whatsapp/pair`) sends nothing to a number, but each request starts a
 * worker container: a per-member route limit keeps a pair → cancel loop from churning sandboxd.
 */
export const PAIR_QR_LIMITS = { perUser: 10, windowSeconds: 600 } as const;
const DAY_SECONDS = 86_400;

export function pairLimitKeys(organizationId: string, userId: string) {
  return {
    cooldown: `ocw:wa-pair:cooldown:${organizationId}:${userId}`,
    numbers: `ocw:wa-pair:numbers:${organizationId}:${userId}`,
    daily: `ocw:wa-pair:daily:${organizationId}:${userId}`,
    org: `ocw:wa-pair:org:${organizationId}`,
  };
}

/** The per-number counter: a digest of the normalized number, bound to no member or organization. */
export function pairTargetKey(core: Core, phone: string) {
  return `ocw:wa-pair:target:${opaque(core, "pair-target", phone)}`;
}

// Every check runs before anything is recorded, atomically, so a refused request leaves every counter untouched.
// KEYS: cooldown, numbers, target, daily, org.
// ARGV: digest, cooldown s, numbers/day, target/day, member/day, org/window, window s, day s.
const ADMIT = `
if redis.call('exists', KEYS[1]) == 1 then return 'cooldown' end
if redis.call('sismember', KEYS[2], ARGV[1]) == 0 and redis.call('scard', KEYS[2]) >= tonumber(ARGV[3]) then
  return 'numbers'
end
if tonumber(redis.call('get', KEYS[3]) or '0') >= tonumber(ARGV[4]) then return 'target' end
if tonumber(redis.call('get', KEYS[4]) or '0') >= tonumber(ARGV[5]) then return 'daily' end
if tonumber(redis.call('get', KEYS[5]) or '0') >= tonumber(ARGV[6]) then return 'org' end
redis.call('set', KEYS[1], '1', 'EX', ARGV[2])
redis.call('sadd', KEYS[2], ARGV[1])
redis.call('expire', KEYS[2], ARGV[8], 'NX')
redis.call('incr', KEYS[3])
redis.call('expire', KEYS[3], ARGV[8], 'NX')
redis.call('incr', KEYS[4])
redis.call('expire', KEYS[4], ARGV[8], 'NX')
redis.call('incr', KEYS[5])
redis.call('expire', KEYS[5], ARGV[7], 'NX')
return 'ok'`;

const REFUSED = {
  cooldown: ["pair_cooldown", "Wait a minute before asking for another code."],
  numbers: ["pair_numbers_limit", "You tried too many numbers today. Try again tomorrow."],
  target: ["pair_target_limit", "Too many codes were requested for this number today. Try again tomorrow."],
  daily: ["pair_daily_limit", "You asked for too many codes today. Try again tomorrow."],
  org: ["pair_org_limit", "Too many pairing codes were requested here. Try again later."],
} as const;
const isRefusal = (v: unknown): v is keyof typeof REFUSED =>
  typeof v === "string" && Object.hasOwn(REFUSED, v);
const unavailable = () =>
  new HttpError(503, "pairing_unavailable", "Pairing by code is unavailable right now. Try again later.");

/**
 * Admits one pairing-code request of `userId` for `phone` (already normalized), or throws a fixed 429. It fails closed
 * with a 503 when Redis is not ready or does not answer within 250 ms. Call it outside any transaction: it never waits
 * on Redis while holding a row lock. A timed-out script may still run late and count the request; that only tightens
 * the limits.
 */
export async function admitPairCode(core: Core, organizationId: string, userId: string, phone: string) {
  const redis = core.bus.pub;
  if (!redis.isReady) throw unavailable();
  const keys = pairLimitKeys(organizationId, userId);
  const L = PAIR_CODE_LIMITS;
  let verdict: unknown;
  try {
    verdict = await answered(redis, RATE_LIMIT_REDIS_TIMEOUT_MS, () =>
      redis.eval(ADMIT, {
        keys: [keys.cooldown, keys.numbers, pairTargetKey(core, phone), keys.daily, keys.org],
        arguments: [
          opaque(core, "pair-number", organizationId, userId, phone),
          String(L.cooldownSeconds),
          String(L.numbersPerDay),
          String(L.perTargetDay),
          String(L.perMemberDay),
          String(L.perOrg),
          String(L.windowSeconds),
          String(DAY_SECONDS),
        ],
      }),
    );
  } catch {
    throw unavailable();
  }
  if (verdict === "ok") return;
  if (!isRefusal(verdict)) throw unavailable();
  const [code, message] = REFUSED[verdict];
  throw new HttpError(429, code, message);
}
