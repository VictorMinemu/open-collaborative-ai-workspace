import { randomUUID } from "node:crypto";
import { miniAppLimits as limits } from "@ocw/contracts";
import type { RedisClient } from "../../lib/redis";

// Count starts over a rolling minute and concurrent work over the maximum mount lifetime.
// The random lease owner makes cleanup safe after a crash or a delayed release.
const ADMIT = `
local t=redis.call('TIME')
local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
local ttl=tonumber(ARGV[1])
redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',now-ttl)
redis.call('ZREMRANGEBYSCORE',KEYS[2],'-inf',now-60000)
if redis.call('ZCARD',KEYS[1])>=tonumber(ARGV[2]) or redis.call('ZCARD',KEYS[2])>=tonumber(ARGV[3]) then return 0 end
redis.call('ZADD',KEYS[1],now,ARGV[4])
redis.call('ZADD',KEYS[2],now,ARGV[4])
redis.call('PEXPIRE',KEYS[1],ttl)
redis.call('PEXPIRE',KEYS[2],60000)
return 1`;

/** Call only after authenticating the mount and before entering a transaction that locks data. */
export async function takeAppSlot(redis: RedisClient, org: string, user: string, mount: string) {
  const base = `mini-app:{${org}:${user}:${mount}}`;
  const token = randomUUID(),
    active = base + ":active";
  const result = await redis.eval(ADMIT, {
    keys: [active, base + ":starts"],
    arguments: [String(limits.mountMs), String(limits.calls), String(limits.startsPerMinute), token],
  });
  if (result !== 1) return null;
  return async () => {
    await redis.zRem(active, token).catch(() => 0);
  };
}
