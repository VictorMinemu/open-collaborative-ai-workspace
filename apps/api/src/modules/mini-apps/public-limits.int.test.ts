import { randomUUID } from "node:crypto";
import { miniAppLimits as limits, MINI_APP_ACTION_PATH } from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { buildApp } from "../../app";
import type { SkillsStack } from "../../testing-skills";
import { fixtureContext } from "./fixtures";
import { activePublic, publicOrigin, publicStack } from "./public-fixtures";
import { reservePublicLink, reservePublicRequest, reservePublicSubmission } from "./public-limits";

let s: SkillsStack;
let peer: Awaited<ReturnType<typeof buildApp>>;
beforeAll(async () => {
  s = await publicStack();
  peer = await buildApp(s.stack.env, { logger: false, secretStore: s.stack.built.core.secretStore });
  await peer.app.ready();
});
// Expire only the mini app test windows in this suite's disposable Redis instance.
afterEach(async () => {
  const redis = peer.core.bus.pub;
  for (const key of await redis.keys("map:public:*")) await redis.pExpire(key, 0);
});
afterAll(async () => {
  await peer?.close();
  await s?.stop();
});

function contexts() {
  const ctx = fixtureContext(s);
  return [ctx, { ...ctx, core: peer.core }] as const;
}
const count = (all: PromiseSettledResult<unknown>[]) => all.filter((r) => r.status === "fulfilled").length;
async function burst(n: number, send: (i: number) => Promise<unknown>) {
  return count(await Promise.allSettled(Array.from({ length: n + 5 }, (_, i) => send(i))));
}

it("uses the trusted client only, counts invalid traffic before lookup and stores irreversibly keyed limits", async () => {
  const { handle, link } = await activePublic(s);
  const addr = "192.0.2.55";
  const host = new URL(publicOrigin).host;
  const available = await burst(limits.publicClientPerMinute, async (i) => {
    const res = await (i % 2 === 0 ? peer : s.stack.built).app.inject({
      method: "POST",
      url: MINI_APP_ACTION_PATH,
      remoteAddress: addr,
      headers: {
        host,
        origin: publicOrigin,
        "sec-fetch-site": "same-origin",
        "sec-fetch-dest": "empty",
        "content-type": "application/json",
        "x-forwarded-for": "198.51.100." + i,
      },
      payload: { op: "check", handle },
    });
    if (res.statusCode !== 200) throw new Error("unavailable");
  });
  expect(available).toBe(limits.publicClientPerMinute);
  const redis = peer.core.bus.pub;
  const keys = await redis.keys("map:public:*");
  expect(keys.length).toBeGreaterThanOrEqual(3);
  expect(keys.join(",")).not.toContain(addr);
  expect(keys.join(",")).not.toContain(handle);
  expect(keys.join(",")).not.toContain(link.id);
  for (const key of keys) {
    const ttl = await redis.pTTL(key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60_000);
  }
});

it("counts link and submission windows independently on both instances, without charging an identical receipt twice", async () => {
  const [left, right] = contexts();
  const link = randomUUID();
  const client = await reservePublicRequest(left, "192.0.2.111");
  const check = (i: number) => reservePublicLink(i % 2 ? left : right, link);
  expect(await burst(limits.publicLinkPerMinute, check)).toBe(limits.publicLinkPerMinute);
  await reservePublicLink(right, randomUUID());
  const submit = (i: number) =>
    reservePublicSubmission(i % 2 ? left : right, client, link, String(i).padStart(64, "0"));
  await submit(1);
  await submit(1);
  expect(await burst(limits.publicSubmitsPerMinute, submit)).toBe(limits.publicSubmitsPerMinute);
  await reservePublicSubmission(left, client, randomUUID(), "1".repeat(64));
});

it("caps the shared installation budget and rejects a disconnected limiter before lookup", async () => {
  const [left, right] = contexts();
  const send = (i: number) => reservePublicRequest(i % 2 ? left : right, "198.51.100." + ((i % 240) + 1));
  expect(await burst(limits.publicPerMinute, send)).toBe(limits.publicPerMinute);
  const connection = peer.core.bus.pub.duplicate();
  await connection.connect();
  connection.destroy();
  const original = peer.core.bus.pub;
  Object.defineProperty(peer.core.bus, "pub", { value: connection, configurable: true });
  try {
    await expect(reservePublicRequest(right, "203.0.113.1")).rejects.toThrow("Mini app unavailable");
  } finally {
    Object.defineProperty(peer.core.bus, "pub", { value: original, configurable: true });
  }
});
