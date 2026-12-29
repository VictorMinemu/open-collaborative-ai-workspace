import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { ConnectorLoopback } from "@ocw/contracts";
import type { FastifyReply } from "fastify";
import type { Core } from "../../core";
import { type InstalledFlowState, installedFlowKey } from "./flow";

/**
 * ADR-0116, ADR-0169: how a sign-in started in the installed app ends. The provider sends the system browser, which has
 * no desktop session, to a callback of ours. The callback parks the outcome under the flow id and sends that browser to
 * the starting machine's loopback with a one-time release. Only the starting session, holding that release, redeems it.
 * A browser elsewhere (a victim consenting to someone else's flow) reaches its own 127.0.0.1, where nothing holds this
 * flow's token. The provider's answer and the release never appear together in a URL.
 */

/** Minted at the callback, stored only as its sha256, and sent once to the starting machine's loopback. */
const mintRelease = () => randomBytes(32).toString("base64url");
const releaseDigest = (release: string) => createHash("sha256").update(release).digest();
/** Constant-time comparison of a presented release against the stored hash. */
export function releaseMatches(release: string, storedHex: string): boolean {
  const stored = Buffer.from(storedHex, "hex");
  const presented = releaseDigest(release);
  return stored.length === presented.length && timingSafeEqual(stored, presented);
}

/** Deletes the completion record only if it is still the value read (one use, no race between two completions). */
export const CONSUME =
  "if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('del',KEYS[1]) end return 0";
/** Replaces a still-pending installed record with its outcome, keeping its TTL (never revives an ended one). */
const PARK =
  "local v = redis.call('get',KEYS[1]) if v and cjson.decode(v).status == 'pending' then redis.call('set',KEYS[1],ARGV[1],'KEEPTTL') return 1 end return 0";

/** An installed sign-in whose record is gone. Fixed text, no redirect, nothing from the query. */
function installedExpiredPage(reply: FastifyReply) {
  return reply
    .code(200)
    .header("cache-control", "no-store")
    .header("referrer-policy", "no-referrer")
    .header("content-security-policy", "default-src 'none'; frame-ancestors 'none'")
    .header("x-content-type-options", "nosniff")
    .type("text/html; charset=utf-8")
    .send(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Tandem</title></head><body><p>This sign-in expired. Return to Tandem and try again.</p></body></html>`,
    );
}

/**
 * Parks what the provider answered and sends the browser to the loopback. Only a record still pending takes it: a
 * release presented before the callback already ended the sign-in. `parked` runs only when it took it.
 */
export async function parkInstalledOutcome(
  core: Core,
  reply: FastifyReply,
  flow: { flowId: string; loopback: ConnectorLoopback },
  outcomeOf: (releaseHash: string) => InstalledFlowState,
  { parked, expired }: { parked?: () => Promise<void>; expired(): void },
) {
  const release = mintRelease();
  const took = await core.bus.pub.eval(PARK, {
    keys: [installedFlowKey(flow.flowId)],
    arguments: [JSON.stringify(outcomeOf(releaseDigest(release).toString("hex")))],
  });
  if (took !== 1) {
    expired();
    return installedExpiredPage(reply);
  }
  await parked?.();
  const { port, flowToken } = flow.loopback;
  return reply
    .code(303)
    .header("cache-control", "no-store")
    .header("referrer-policy", "no-referrer")
    .header("location", `http://127.0.0.1:${port}/ocw/connector/${flowToken}?release=${release}`)
    .send();
}
