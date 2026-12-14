import { randomUUID } from "node:crypto";
import { WEB_LIMITS, type WebProviderId, type WebProviderOutcome } from "@ocw/contracts";
import type { RedisClient } from "../../lib/redis";
import type { ProviderRate } from "./types";

type QuotaId = WebProviderId | "github_read" | "wayback" | "x_oembed";
// Every physical request counts against the installation's public IP. Use the Redis clock and one atomic
// admission for rolling windows, UTC-day quota and a token-owned concurrency lease. No raw queries or orgs.
const ADMIT = `
if redis.call('EXISTS',KEYS[7])==1 then return 0 end
local t=redis.call('TIME')
local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
local day=math.floor(now/86400000)
local windows={1000,60000,3600000,tonumber(ARGV[4]),30000}
local limits={tonumber(ARGV[1]),tonumber(ARGV[2]),tonumber(ARGV[3]),1,tonumber(ARGV[5])}
local budget=tonumber(ARGV[6])
local function total()
  if tonumber(redis.call('HGET',KEYS[6],'day'))~=day then return 0 end
  return tonumber(redis.call('HGET',KEYS[6],'used')) or 0
end
local used=total()
if budget>0 and used>=budget then return 0 end
for i=1,5 do
  if limits[i]>0 and windows[i]>0 then
    redis.call('ZREMRANGEBYSCORE',KEYS[i],'-inf',now-windows[i])
    if redis.call('ZCARD',KEYS[i])>=limits[i] then return 0 end
  end
end
for i=1,5 do
  if limits[i]>0 and windows[i]>0 then
    redis.call('ZADD',KEYS[i],now,ARGV[7])
    redis.call('PEXPIRE',KEYS[i],windows[i])
  end
end
if budget>0 then
  redis.call('HSET',KEYS[6],'day',day,'used',used+1)
  redis.call('PEXPIREAT',KEYS[6],(day+1)*86400000)
end
return 1`;

const quota = (id: QuotaId) => `web:quota:{${id}}`;
export async function takeProviderToken(
  redis: RedisClient,
  id: QuotaId,
  rate: ProviderRate,
): Promise<(() => Promise<void>) | null> {
  const token = randomUUID();
  const keys = ["sec", "min", "hour", "gap", "lease", "day", "pause"].map((s) => `${quota(id)}:${s}`);
  const args = [
    rate.perSecond,
    rate.perMinute,
    rate.perHour,
    rate.minIntervalMs,
    rate.concurrent,
    rate.dailyBudget,
  ].map((n) => String(n ?? 0));
  const admitted = await redis.eval(ADMIT, { keys, arguments: [...args, token] });
  if (admitted !== 1) return null;
  return async () => {
    if (rate.concurrent) await redis.zRem(`${quota(id)}:lease`, token);
  };
}

export async function dailyBudgetLeft(redis: RedisClient, id: QuotaId, max: number): Promise<number> {
  const used = await redis.hGet(`${quota(id)}:day`, "used");
  return Math.max(0, max - Number(used ?? 0));
}
const cooldown = (orgId: string, id: WebProviderId) => `web:cooldown:${orgId}:${id}`;
const REST = `
local old=tonumber(redis.call('GET',KEYS[1])) or 0
if old<tonumber(ARGV[1]) then redis.call('SET',KEYS[1],ARGV[1],'PX',ARGV[2]) end
return 1`;
export async function setCooldown(
  redis: RedisClient,
  orgId: string,
  id: WebProviderId,
  outcome: WebProviderOutcome,
  retryAfterMs?: number,
): Promise<void> {
  if (outcome !== "blocked" && outcome !== "error" && outcome !== "timeout") return;
  const standard = outcome === "blocked" ? WEB_LIMITS.cooldownBlockedMs : WEB_LIMITS.cooldownErrorMs;
  const ms =
    retryAfterMs && Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? Math.min(Math.ceil(retryAfterMs), 86400000)
      : standard;
  await redis.eval(REST, { keys: [cooldown(orgId, id)], arguments: [String(Date.now() + ms), String(ms)] });
}
export async function cooldownUntil(
  redis: RedisClient,
  orgId: string,
  id: WebProviderId,
): Promise<number | null> {
  const until = Number(await redis.get(cooldown(orgId, id)));
  return until > Date.now() ? until : null;
}

// A remote backoff or a reduced IP allowance also applies to other organizations using the same address.
const APPLY_LIMIT = `
local t=redis.call('TIME')
local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
local day=math.floor(now/86400000)
local limit=tonumber(ARGV[1])
local remaining=tonumber(ARGV[2])
local ms=tonumber(ARGV[3])
if remaining>=0 and remaining<limit then
  local used=tonumber(redis.call('HGET',KEYS[1],'used')) or 0
  redis.call('HSET',KEYS[1],'day',day,'used',math.max(used,limit-remaining))
  redis.call('PEXPIREAT',KEYS[1],(day+1)*86400000)
end
if ms>0 and ms>redis.call('PTTL',KEYS[2]) then redis.call('SET',KEYS[2],'1','PX',ms) end
return 1`;

export async function recordProviderLimit(
  redis: RedisClient,
  id: QuotaId,
  limit: number,
  remaining?: number,
  backoffMs?: number,
) {
  await redis.eval(APPLY_LIMIT, {
    keys: [`${quota(id)}:day`, `${quota(id)}:pause`],
    arguments: [String(limit), String(remaining ?? -1), String(Math.min(backoffMs ?? 0, 86_400_000))],
  });
}
