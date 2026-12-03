import { randomUUID } from "node:crypto";

/**
 * Review WR-01, WR-02: how many dictations run at once.
 *
 * - **One per member**, across API instances: a `SET NX PX` slot in Redis, taken before the daily cap is read and given
 *   back only once the usage row is written. The cap check, the engine call and the usage row therefore never overlap
 *   with another dictation of the same member, so the cap cannot be overrun by a burst. With Redis unreachable the slot
 *   is held in this instance's memory instead (the rate limiter's fallback rule).
 * - **At most `maxConcurrent` per instance** (`OCW_DICTATION_MAX_CONCURRENT`): each one holds its audio in memory, so
 *   this bounds what dictation can take from the API process. The next one is refused at once.
 *
 * A slot expires on its own after `ttlMs` (a crashed instance never locks a member out for good).
 */

/** The two Redis commands the slots use (node-redis' signatures). */
export interface SlotRedis {
  set(
    key: string,
    value: string,
    opts: { condition: "NX"; expiration: { type: "PX"; value: number } },
  ): Promise<string | null>;
  // Redis EVAL of the fixed compare-and-delete script below (Lua run by Redis, never JavaScript).
  eval(script: string, opts: { keys: string[]; arguments: string[] }): Promise<unknown>;
}

export interface DictationSlot {
  release(): Promise<void>;
}

export interface DictationSlots {
  acquire(userId: string): Promise<DictationSlot | "member_busy" | "server_busy">;
  /** Dictations this instance runs now. */
  inFlight(): number;
}

/** Engine deadline (120 s) plus a slow upload. */
export const DICTATION_SLOT_TTL_MS = 180_000;
const KEY_PREFIX = "ocw:dictation:inflight:";
const RELEASE =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

export function createDictationSlots(opts: {
  redis: SlotRedis;
  maxConcurrent: number;
  ttlMs?: number;
}): DictationSlots {
  const ttlMs = opts.ttlMs ?? DICTATION_SLOT_TTL_MS;
  let running = 0;
  /** Members holding a slot in this instance's memory while Redis does not answer. */
  const local = new Set<string>();

  /** The member's slot with this dictation's own token as its value, so a release never deletes someone else's. */
  async function claimMember(userId: string, token: string): Promise<"redis" | "local" | null> {
    try {
      const won = await opts.redis.set(`${KEY_PREFIX}${userId}`, token, {
        condition: "NX",
        expiration: { type: "PX", value: ttlMs },
      });
      return won === "OK" ? "redis" : null;
    } catch {
      if (local.has(userId)) return null;
      local.add(userId);
      return "local";
    }
  }

  return {
    inFlight: () => running,
    async acquire(userId) {
      if (running >= opts.maxConcurrent) return "server_busy";
      running++;
      const token = randomUUID();
      const key = `${KEY_PREFIX}${userId}`;
      const held = await claimMember(userId, token);
      if (!held) {
        running--;
        return "member_busy";
      }
      let released = false;
      return {
        async release() {
          if (released) return;
          released = true;
          running--;
          if (held === "local") local.delete(userId);
          else await opts.redis.eval(RELEASE, { keys: [key], arguments: [token] }).catch(() => 0);
        },
      };
    },
  };
}
