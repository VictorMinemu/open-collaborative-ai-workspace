import { createHash, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import {
  DeviceEnrollmentChallenge,
  DeviceGrantBinding,
  type DeviceProofChallenge,
  DeviceRecoveryChallenge,
  deviceProofBytes,
} from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { pairLegacyDevice } from "../../testing-workzone";

/** ADR-0110: a device that holds its v0.6.8 token binds its own key, once, audited. */

const ADMIN = { name: "Víctor Ruiz", email: "victor@example.test", password: "correct-horse-battery" };

interface Ctx {
  stack: TestStack;
  su: pg.Client;
  admin: TestClient;
}

async function start(env: Record<string, string> = {}): Promise<Ctx> {
  const stack = await startTestStack({ env: { LOG_LEVEL: "warn", ...env } });
  const su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  const admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    ...ADMIN,
    orgName: "Autofy Labs",
  });
  expect(setup.status, JSON.stringify(setup.body)).toBe(200);
  return { stack, su, admin };
}

function key() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const x = publicKey.export({ format: "jwk" }).x!;
  return {
    privateKey,
    publicKey: x,
    fingerprint: createHash("sha256").update(Buffer.from(x, "base64url")).digest("hex"),
  };
}
const prove = (challenge: DeviceProofChallenge, privateKey: KeyObject) => ({
  version: 1 as const,
  algorithm: "Ed25519" as const,
  signature: sign(null, deviceProofBytes(challenge), privateKey).toString("base64url"),
});

async function post(ctx: Ctx, path: string, body: unknown, token?: string) {
  const res = await fetch(`${ctx.stack.baseUrl}/api/v1/devices/${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as unknown };
}

async function challenge(ctx: Ctx, token: string, publicKey: string) {
  const res = await post(ctx, "legacy-upgrade/challenge", { publicKey }, token);
  return { status: res.status, challenge: DeviceEnrollmentChallenge.safeParse(res.body).data };
}

async function row(ctx: Ctx, deviceId: string) {
  const res = await ctx.su.query(
    "select identity_state, key_generation, key_fingerprint, token_hash, name from app.devices where id = $1",
    [deviceId],
  );
  return res.rows[0] as {
    identity_state: string;
    key_generation: number;
    key_fingerprint: string | null;
    token_hash: string | null;
    name: string;
  };
}

describe("legacy token self-upgrade (transition mode on)", () => {
  let ctx: Ctx;
  beforeAll(async () => {
    ctx = await start();
  }, 180_000);
  afterAll(async () => {
    await ctx?.su.end();
    await ctx?.stack.stop();
  });

  it("binds the presented key with the same device ID, clears the token and audits it once", async () => {
    const { deviceId, token } = await pairLegacyDevice(ctx.stack, ctx.admin, "Ubuntu server");
    const k = key();
    const started = await challenge(ctx, token, k.publicKey);
    expect(started.status).toBe(200);
    const c = started.challenge!;
    expect(c.purpose === "upgrade" && c.deviceId === deviceId && c.fingerprint === k.fingerprint).toBe(true);
    const done = await post(
      ctx,
      "legacy-upgrade",
      { challengeId: c.challengeId, proof: prove(c, k.privateKey) },
      token,
    );
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    const binding = DeviceGrantBinding.parse(done.body);
    expect(binding).toEqual({
      deviceId,
      organizationId: c.organizationId,
      generation: 1,
      recoveryId: c.approvalId,
    });
    expect(await row(ctx, deviceId)).toEqual({
      identity_state: "bound",
      key_generation: 1,
      key_fingerprint: k.fingerprint,
      token_hash: null,
      name: "Ubuntu server",
    });
    const audit = await ctx.su.query(
      "select metadata from app.audit_events where action = 'device.identity_bound' and device_id = $1",
      [deviceId],
    );
    expect(audit.rows).toEqual([{ metadata: { intent: "upgrade", generation: 1, via: "legacy_token" } }]);

    // The same challenge is one-use.
    const replay = await post(
      ctx,
      "legacy-upgrade",
      { challengeId: c.challengeId, proof: prove(c, k.privateKey) },
      token,
    );
    expect(replay.status).not.toBe(200);
    // The retired token can neither start another binding nor exchange.
    expect((await challenge(ctx, token, key().publicKey)).status).toBe(401);
    const exchange = await fetch(`${ctx.stack.baseUrl}/api/v1/devices/token`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(exchange.status).toBe(401);
  });

  it("recovers a lost reply with the same key through the ordinary recovery routes", async () => {
    const { deviceId, token } = await pairLegacyDevice(ctx.stack, ctx.admin, "Lost reply server");
    const k = key();
    const c = (await challenge(ctx, token, k.publicKey)).challenge!;
    expect(
      (
        await post(
          ctx,
          "legacy-upgrade",
          { challengeId: c.challengeId, proof: prove(c, k.privateKey) },
          token,
        )
      ).status,
    ).toBe(200);
    // The reply was lost. The device saved these public coordinates before signing.
    const recovery = {
      organizationId: c.organizationId,
      ownerUserId: c.ownerUserId,
      clientId: c.clientId,
      deviceId,
      generation: 1,
      fingerprint: k.fingerprint,
      approvalId: c.approvalId,
    };
    const rc = await post(ctx, "pairings/recover/challenge", recovery);
    expect(rc.status).toBe(200);
    const rchallenge = DeviceRecoveryChallenge.parse(rc.body);
    const recovered = await post(ctx, "pairings/recover", {
      challengeId: rchallenge.challengeId,
      proof: prove(rchallenge, k.privateKey),
      publicKey: k.publicKey,
    });
    expect(recovered.status, JSON.stringify(recovered.body)).toBe(200);
    expect(DeviceGrantBinding.parse(recovered.body)).toEqual({
      deviceId,
      organizationId: c.organizationId,
      generation: 1,
      recoveryId: c.approvalId,
    });
  });

  it("refuses a proof from a different key, a JWT bearer and a missing token", async () => {
    const { deviceId, token } = await pairLegacyDevice(ctx.stack, ctx.admin, "Forged key server");
    const k = key();
    const c = (await challenge(ctx, token, k.publicKey)).challenge!;
    const other = key();
    const forged = await post(
      ctx,
      "legacy-upgrade",
      { challengeId: c.challengeId, proof: prove(c, other.privateKey) },
      token,
    );
    expect(forged.status).not.toBe(200);
    expect((await row(ctx, deviceId)).identity_state).toBe("unbound");
    expect((await challenge(ctx, "", k.publicKey)).status).toBe(401);
    expect((await challenge(ctx, "a.b.c", k.publicKey)).status).toBe(401);
    expect((await challenge(ctx, `ocwd_${"x".repeat(43)}`, k.publicKey)).status).toBe(401);
  });
});

describe("legacy token self-upgrade with OCW_ACCEPT_LEGACY_DEVICE_TOKEN=false", () => {
  let ctx: Ctx;
  beforeAll(async () => {
    ctx = await start({ OCW_ACCEPT_LEGACY_DEVICE_TOKEN: "false" });
  }, 180_000);
  afterAll(async () => {
    await ctx?.su.end();
    await ctx?.stack.stop();
  });

  it("never binds a key with a legacy token", async () => {
    const { deviceId, token } = await pairLegacyDevice(ctx.stack, ctx.admin, "Closed server");
    expect((await challenge(ctx, token, key().publicKey)).status).toBe(401);
    expect((await row(ctx, deviceId)).identity_state).toBe("unbound");
  });
});
