import { createHmac, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { miniAppLimits as limits } from "@ocw/contracts";
import { type MiniApps, unavailable } from "./context";

// All replicas use one Redis clock. Remove elapsed members and check all ceilings
// before adding anything. A rejected client cannot consume the installation budget.
const admit = `
local time=redis.call('TIME')
local now=time[1]*1000+math.floor(time[2]/1000)
for i,key in ipairs(KEYS) do
  redis.call('ZREMRANGEBYSCORE',key,'-inf',now-60000)
  if not redis.call('ZSCORE',key,ARGV[1]) and redis.call('ZCARD',key)>=tonumber(ARGV[i+1]) then return 0 end
end
for i,key in ipairs(KEYS) do
  redis.call('ZADD',key,'NX',now,ARGV[1])
  redis.call('PEXPIRE',key,60000)
end
return 1`;

function digest(ctx: MiniApps, purpose: string, value: string) {
  return createHmac("sha256", ctx.core.env.OCW_ENCRYPTION_KEY)
    .update("ocw/mini-apps/limit/v1\0")
    .update(purpose)
    .update("\0")
    .update(value)
    .digest("hex");
}
export type PublicClient = { readonly key: string };

async function reserve(ctx: MiniApps, counters: [string, number][], member: string = randomUUID()) {
  const redis = ctx.core.bus.pub;
  if (!redis.isReady || !ctx.core.env.miniAppPublicEnabled) throw unavailable();
  const installation = digest(ctx, "installation", "public");
  const keys = counters.map(([key]) => "map:public:{" + installation + "}:" + key);
  let timer: NodeJS.Timeout | undefined;
  try {
    const result = await Promise.race([
      redis.eval(admit, { keys, arguments: [member, ...counters.map(([, max]) => String(max))] }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(unavailable()), 500);
      }),
    ]);
    if (result !== 1) throw unavailable();
  } catch {
    throw unavailable();
  } finally {
    clearTimeout(timer);
  }
}

/** The only input here is Fastify's trusted-proxy-aware req.ip. Never read a forwarded header. */
export async function reservePublicRequest(ctx: MiniApps, address: string): Promise<PublicClient> {
  const ip = address.replace(/^::ffff:(?=\d+\.)/i, "");
  const version = isIP(ip);
  if (!version) throw unavailable();
  const normalized = version === 6 ? new URL("http://[" + ip + "]").hostname : ip;
  const key = digest(ctx, "client", normalized);
  await reserve(ctx, [
    ["all", limits.publicPerMinute],
    ["client:" + key, limits.publicClientPerMinute],
  ]);
  return { key };
}
export async function reservePublicLink(ctx: MiniApps, linkId: string) {
  await reserve(ctx, [["link:" + digest(ctx, "link", linkId), limits.publicLinkPerMinute]]);
}

export async function reservePublicSubmission(
  ctx: MiniApps,
  client: PublicClient,
  linkId: string,
  attemptHash: string,
) {
  const bucket = digest(ctx, "form", linkId + ":" + client.key);
  await reserve(
    ctx,
    [["form:" + bucket, limits.publicSubmitsPerMinute]],
    digest(ctx, "attempt", attemptHash),
  );
}
