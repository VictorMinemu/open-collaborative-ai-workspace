import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { DeviceAccessToken, DeviceExchangeChallenge, type DeviceProofChallenge } from "@ocw/contracts";
import { decodeJwt } from "jose";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../../lib/crypto";
import { TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { eventually } from "../../testing-device";
import { pairSignedDevice, type SignedTestDevice } from "../../testing-device-grant";
import { type DeviceReplicas, startDeviceReplicas } from "../../testing-device-replicas";
import { invite, pairLegacyDevice } from "../../testing-workzone";

const challengePath = "/api/v1/devices/challenge";
const tokenPath = "/api/v1/devices/token";
const recordKey = (id: string) => `ocw:device:v1:exchange:${sha256Hex(id)}`;
const lines: string[] = [];
let stack: DeviceReplicas;
let su: pg.Client;
let admin: TestClient;
let machine: SignedTestDevice;
let second: SignedTestDevice;
let left: TestClient;
let right: TestClient;
const core = () => stack.built.core;

beforeAll(async () => {
  stack = await startDeviceReplicas({
    env: { OCW_TRUST_PROXY: "1", LOG_LEVEL: "debug" },
    logStream: { write: (line) => void lines.push(line) },
  });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Fixture administrator",
    email: "admin@example.test",
    password: "a-test-only-password",
    orgName: "Exchange fixtures",
  });
  expect(setup.status).toBe(200);
  left = new TestClient(stack.baseUrl);
  right = stack.clientOnPeer(left);
  machine = await pairSignedDevice(stack, admin);
  second = await pairSignedDevice(stack, admin);
}, 180_000);
afterAll(async () => {
  try {
    await su?.end();
  } finally {
    await stack?.stop();
  }
});

type Reply = Awaited<ReturnType<TestClient["request"]>>;
function noCache(reply: Reply) {
  expect(reply.headers.get("cache-control")).toBe("no-store");
  expect(reply.headers.get("pragma")).toBe("no-cache");
}
function refused(reply: Reply) {
  expect(reply.status).toBe(401);
  noCache(reply);
  expect(
    isDeepStrictEqual(reply.body, {
      error: { code: "invalid_device_token", message: "Invalid device token" },
    }),
  ).toBe(true);
}

function context(who: SignedTestDevice) {
  const { deviceId, organizationId, generation, keyId } = who.claims;
  return {
    deviceId,
    organizationId,
    generation,
    fingerprint: keyId,
    ownerUserId: who.ownerUserId,
    clientId: who.clientId,
  };
}
async function challenge(who = machine, change: Record<string, unknown> = {}, client = left) {
  const input = { ...context(who), ...change };
  const before = Date.now();
  const res = await client.request("POST", challengePath, input);
  expect(res.status).toBe(200);
  noCache(res);
  const parsed = DeviceExchangeChallenge.safeParse(res.body);
  if (!parsed.success) throw new Error("Invalid exchange response");
  const { nonce, challengeId, expiresAt, ...actual } = parsed.data;
  expect(
    isDeepStrictEqual(actual, {
      ...input,
      purpose: "exchange",
      algorithm: "Ed25519",
      version: 1,
      audience: "ocw-device",
      origin: new URL(stack.env.OCW_PUBLIC_API_URL).origin,
    }),
  ).toBe(true);
  expect(expiresAt).toBeGreaterThan(before);
  expect(expiresAt).toBeLessThanOrEqual(Date.now() + 60_000);
  return parsed.data;
}
const answer = (c: DeviceProofChallenge, who = machine) => ({
  challengeId: c.challengeId,
  publicKey: who.publicKey,
  proof: who.prove(c),
});
const redeem = (body: unknown, client = right) => client.request("POST", tokenPath, body);
const bearer = (value: string) => ({ headers: { authorization: `Bearer ${value}` } });
async function verified(res: Reply, who = machine) {
  expect(res.status).toBe(200);
  noCache(res);
  const value = DeviceAccessToken.safeParse(res.body);
  if (!value.success) throw new Error("Invalid token response");
  const { token } = value.data;
  const payload = decodeJwt(token);
  expect(payload.exp! - payload.iat!).toBe(600);
  expect(isDeepStrictEqual(await core().identity.verifyDeviceAccessToken(token), who.claims)).toBe(true);
  return token;
}
async function events(who: SignedTestDevice) {
  const result = await su.query(
    "select * from app.audit_events where device_id=$1 and action='device.token_issued' order by id",
    [who.claims.deviceId],
  );
  return result.rows;
}

describe("proof of the enrolled key for a fresh device JWT", () => {
  it("issues opaque short-lived challenges without consulting or exposing the tenant", async () => {
    const tenant = vi.spyOn(core().db, "withTenant");
    try {
      const first = await challenge();
      const next = await challenge();
      const unknown = await challenge(machine, {
        organizationId: randomUUID(),
        ownerUserId: randomUUID(),
        deviceId: randomUUID(),
      });
      expect(first.nonce !== next.nonce && first.challengeId !== next.challengeId).toBe(true);
      expect(Object.keys(first).sort()).toEqual(Object.keys(unknown).sort());
      expect(tenant.mock.calls.length).toBe(0);
      const key = recordKey(first.challengeId);
      const redis = core().bus.pub;
      const ttl = await redis.pTTL(key);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(60_000);
      expect(await redis.exists(`ocw:device:v1:exchange:${first.challengeId}`)).toBe(0);
    } finally {
      tenant.mockRestore();
    }
  });
  it.each([-250, 250])("redeems across replicas with a %i ms clock offset", async (offset) => {
    const issued = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(issued);
    try {
      const c = await challenge(machine, {}, left);
      const received = issued + offset + 20;
      clock.mockReturnValue(received);
      const body = answer(c);
      const reply = await redeem(body, right);
      expect(reply.status).toBe(200);
      expect(c.expiresAt > received && c.expiresAt <= received + 60_000).toBe(true);
      refused(await redeem(body, left));
    } finally {
      clock.mockRestore();
    }
  });
  it("claims a proof once across two replicas, audits the device, and never renews from a JWT", async () => {
    const c = await challenge();
    const body = answer(c);
    const before = (await events(machine)).length;
    const replies = await Promise.all([redeem(body, left), redeem(body, right)]);
    expect(replies.map((r) => r.status).sort()).toEqual([200, 401]);
    refused(replies.find((r) => r.status === 401)!);
    const token = await verified(replies.find((r) => r.status === 200)!);
    refused(await redeem(body));
    const rows = await events(machine);
    expect(rows.length).toBe(before + 1);
    const row = rows.at(-1);
    expect(row).toMatchObject({
      organization_id: c.organizationId,
      actor_kind: "device",
      actor_id: c.deviceId,
      user_id: c.ownerUserId,
      resource_type: "device",
      resource_id: c.deviceId,
      result: "success",
    });
    expect(isDeepStrictEqual(row.metadata, { generation: c.generation })).toBe(true);
    for (const credential of [token, machine.bootstrap, await admin.token()]) {
      refused(await left.request("POST", tokenPath, undefined, bearer(credential)));
    }
    const allText = lines.join("") + JSON.stringify(rows);
    expect(
      [
        machine.bootstrap,
        body.publicKey,
        c.fingerprint,
        c.nonce,
        c.challengeId,
        body.proof.signature,
        token,
      ].some((value) => allText.includes(value)),
    ).toBe(false);
    await verified(await redeem(answer(await challenge(machine, {}, right)), left));
    expect([...stack.built.authz.undecided, ...stack.peer.built.authz.undecided]).toHaveLength(0);
  });
  it("rejects substitution of any enrolled identity field and burns a well-shaped invalid proof", async () => {
    const baseline = (await events(machine)).length;
    for (const change of [
      { organizationId: randomUUID() },
      { ownerUserId: randomUUID() },
      { clientId: "another-client" },
      { deviceId: second.claims.deviceId },
      { generation: machine.claims.generation + 1 },
      { fingerprint: second.claims.keyId },
    ]) {
      const c = await challenge(machine, change);
      refused(await redeem(answer(c, change.fingerprint ? second : machine)));
    }
    const bad = await challenge();
    refused(await redeem({ ...answer(bad), proof: second.prove(bad) }));
    refused(await redeem(answer(bad), left));
    const wrongKind = await challenge();
    refused(await redeem(answer({ ...wrongKind, purpose: "recovery", approvalId: randomUUID() })));
    const wrongOrigin = await challenge();
    refused(await redeem(answer({ ...wrongOrigin, origin: "https://other.invalid" })));
    expect((await events(machine)).length).toBe(baseline);
  });
  it("rejects expired, corrupted or unavailable shared state without falling back to local verification", async () => {
    const redis = core().bus.pub;
    const expired = await challenge();
    const key = recordKey(expired.challengeId);
    await redis.pExpire(key, 1);
    await eventually(async () => (await redis.exists(key)) === 0);
    refused(await redeem(answer(expired)));
    for (const change of [
      { audience: "ocw:device-link" },
      { purpose: "socket" },
      { origin: "https://other.invalid" },
      { expiresAt: Date.now() - 1 },
    ]) {
      const c = await challenge();
      await redis.set(recordKey(c.challengeId), JSON.stringify({ ...c, ...change }), {
        expiration: { type: "EX", value: 60 },
      });
      refused(await redeem(answer(c)));
    }
    const c = await challenge();
    const marker = randomUUID();
    const read = vi.spyOn(redis, "getDel").mockRejectedValueOnce(new Error(marker));
    try {
      refused(await redeem(answer(c), left));
    } finally {
      read.mockRestore();
    }
    const reserve = vi.spyOn(redis, "set").mockRejectedValueOnce(new Error(marker));
    try {
      refused(await left.request("POST", challengePath, context(machine)));
    } finally {
      reserve.mockRestore();
    }
    expect(lines.some((line) => line.includes(marker))).toBe(false);
  });
  it("rechecks expiry after waiting for a locked row and rolls back on failed audit", async () => {
    const before = (await events(machine)).length;
    const c = await challenge();
    await stack.withLockedDevice(c.deviceId, async (gate) => {
      const pending = redeem(answer(c));
      const clock = vi.spyOn(Date, "now");
      try {
        await gate.waitForWaiters();
        clock.mockReturnValue(c.expiresAt);
        await gate.release();
        refused(await pending);
      } finally {
        clock.mockRestore();
        await gate.release();
        await pending;
      }
    });
    const next = answer(await challenge());
    const audit = vi
      .spyOn(core().audit, "record")
      .mockRejectedValueOnce(new Error("Synthetic audit failure"));
    try {
      refused(await redeem(next, left));
    } finally {
      audit.mockRestore();
    }
    refused(await redeem(next));
    expect((await events(machine)).length).toBe(before);
  });
  it("rejects a signed-out owner's stale credential, and a real proof after membership loss", async () => {
    const { client, userId } = await invite(
      stack,
      admin,
      "former@example.test",
      "Fixture owner",
      "developer",
    );
    const owned = await pairSignedDevice(stack, client);
    await verified(await redeem(answer(await challenge(owned), owned)), owned);
    const stale = await client.token();
    const proof = answer(await challenge(owned), owned);
    expect((await client.request("POST", "/api/auth/sign-out", {})).status).toBe(200);
    refused(await left.request("POST", tokenPath, undefined, bearer(stale)));
    refused(await left.request("POST", tokenPath, proof, bearer(stale)));
    await su.query("update app.org_members set deactivated_at=now() where user_id=$1", [userId]);
    refused(await redeem(proof));
    refused(await redeem(answer(await challenge(owned), owned)));
    expect((await events(owned)).length).toBe(1);
  });
  it("holds both replicas behind an earlier revocation and issues nothing once it commits", async () => {
    const victim = await pairSignedDevice(stack, admin);
    const { deviceId } = victim.claims;
    const jwt = await verified(await redeem(answer(await challenge(victim), victim)), victim);
    const path = `/api/v1/runtime/skills/${randomUUID()}`;
    const read = (client: TestClient) => client.request("GET", path, undefined, bearer(jwt));
    // On this isolated stack the authenticated handler reaches the explicit no-storage branch.
    for (const client of [left, right]) {
      const accepted = await read(client);
      expect(accepted.status).toBe(503);
      expect(accepted.body?.error).toMatchObject({ code: "storage_unavailable" });
    }
    const first = answer(await challenge(victim), victim);
    const next = answer(await challenge(victim, {}, right), victim);
    await stack.withLockedDevice(deviceId, async (gate) => {
      const revoke = su.query("update app.devices set revoked_at=now() where id=$1", [deviceId]);
      const waiting: Promise<Reply>[] = [];
      try {
        await gate.waitForWaiters();
        waiting.push(redeem(first, left), redeem(next, right), read(left), read(right));
        await gate.waitForWaiters(5);
        await gate.release();
        expect((await revoke).rowCount).toBe(1);
        const replies = await Promise.all(waiting);
        for (const exchange of replies.slice(0, 2)) refused(exchange);
        expect(replies.slice(2).map((reply) => reply.status)).toEqual([401, 401]);
      } finally {
        await gate.release();
        await Promise.allSettled([revoke, ...waiting]);
      }
    });
    refused(await redeem(answer(await challenge(victim), victim)));
    expect((await events(victim)).length).toBe(1);
  }, 30_000);
  it("refuses raw exchange before and after pairing and invalidates replaced proof", async () => {
    const initial = await pairLegacyDevice(stack, admin, "Upgrading device");
    const legacy = () => left.request("POST", tokenPath, undefined, bearer(initial.token));
    // ADR-0104 transition mode (default): only the bare v0.6.8 exchange of an unbound device is admitted.
    expect((await legacy()).status).toBe(200);
    refused(await left.request("POST", tokenPath, null, bearer(initial.token)));
    refused(await left.request("POST", tokenPath, { challengeId: randomUUID() }, bearer(initial.token)));
    refused(await left.request("POST", tokenPath, answer(await challenge()), bearer(initial.token)));
    const upgraded = await pairSignedDevice(stack, admin, { intent: "upgrade", deviceId: initial.deviceId });
    refused(await legacy());
    await verified(await redeem(answer(await challenge(upgraded), upgraded)), upgraded);
    const stale = answer(await challenge(upgraded), upgraded);
    const replaced = await pairSignedDevice(stack, admin, {
      intent: "replace_lost_key",
      deviceId: initial.deviceId,
    });
    refused(await redeem(stale));
    refused(await redeem(answer(await challenge(upgraded), upgraded)));
    await verified(await redeem(answer(await challenge(replaced), replaced)), replaced);
  });
  it("limits unauthenticated work before lookup, rejects mixed credentials and refuses insecure transport", async () => {
    const input = context(machine);
    const extra = await left.request("POST", challengePath, { ...input, audience: "wrong" });
    refused(extra);
    refused(await left.request("POST", challengePath, input, bearer(machine.bootstrap)));
    refused(await left.request("POST", `${challengePath}?test=1`, input));
    refused(
      await left.request("POST", challengePath, input, { headers: { "x-forwarded-for": "192.0.2.12" } }),
    );
    const oversized = await left.request("POST", challengePath, { ...input, padding: "x".repeat(3000) });
    expect(oversized.status).toBe(413);
    noCache(oversized);
    const headers = { "x-forwarded-for": "127.0.0.37" };
    for (let i = 0; i < 60; i++) {
      const res = await (i % 2 ? left : right).request("POST", challengePath, input, { headers });
      expect(res.status).toBe(200);
    }
    const limited = await left.request("POST", challengePath, input, { headers });
    expect(limited.status).toBe(429);
    noCache(limited);
  });
});
