import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { MODEL_PROXY_TOKEN_AUDIENCE, MODEL_PROXY_TOKEN_TTL_SECONDS } from "@ocw/contracts";
import type { FastifyRequest } from "fastify";
import { decodeJwt, decodeProtectedHeader } from "jose";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { FakeDevice } from "../../testing-device";
import { pairSignedDevice, type SignedTestDevice } from "../../testing-device-grant";
import { pairLegacyDevice } from "../../testing-workzone";
import { authenticateDeviceJwt } from "../device";
import { createPermissionService } from "../organization";
import { createTokenService, DEVICE_TOKEN_TTL_SECONDS, type TokenAuth } from "./jwt";

const ADMIN = {
  name: "Víctor Ruiz",
  email: "victor@example.test",
  password: "correct-horse-battery",
  orgName: "Autofy Labs",
};
const MEMBER = { name: "Alex Kim", password: "another-long-password" };

let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let member: TestClient;
let orgId: string;
let adminId: string;
let memberId: string;
let signed: SignedTestDevice;

const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, noCookies: true });
const nowSeconds = () => Math.floor(Date.now() / 1000);

beforeAll(async () => {
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", { token: TEST_SETUP_TOKEN, ...ADMIN });
  expect(setup.status).toBe(200);
  const body = setup.body as { organization: { id: string }; user: { id: string } };
  orgId = body.organization.id;
  adminId = body.user.id;
  signed = await pairSignedDevice(stack, admin);

  const inv = await admin.request("POST", "/api/v1/invitations", {
    email: "alex@example.test",
    role: "developer",
  });
  member = new TestClient(stack.baseUrl);
  const accepted = await member.request("POST", `/api/v1/invitations/${inv.body!.id}/accept`, MEMBER);
  expect(accepted.status).toBe(200);
  memberId = (accepted.body as { user: { id: string } }).user.id;
});

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

/** A user-shaped token signed by our own key with chosen claims (to isolate one failing check). */
const craft = async (claims: Record<string, unknown>) => {
  const { token } = await stack.built.core.identity.auth.api.signJWT({ body: { payload: claims } });
  return token;
};

/** 07.18.1 (D-04, T-07.18.1-07-03): a model-proxy credential for one session on one device. */
const proxyInput = (overrides: Record<string, unknown> = {}) => ({
  use: "session" as const,
  subject: randomUUID(),
  deviceId: randomUUID(),
  organizationId: orgId,
  runtime: "claude-code" as const,
  ...overrides,
});

describe("live generation-bound device authentication", () => {
  const guard = (token: string, transport: "socket" | "http" = "http", req = {} as FastifyRequest) =>
    authenticateDeviceJwt(stack.built.core, createPermissionService(stack.built.core), req, token, transport);
  function fixturePayload(device: SignedTestDevice) {
    const iat = nowSeconds();
    const { deviceId: sub, organizationId: org, keyId, generation } = device.claims;
    return {
      sub,
      org,
      typ: "device",
      aud: "ocw:device-link",
      iss: stack.env.OCW_PUBLIC_API_URL,
      iat,
      exp: iat + 600,
      keyId,
      generation,
    };
  }

  it.each([-250, 250])("accepts a fresh signed device token across a %i ms clock offset", async (offset) => {
    const issued = nowSeconds() * 1000 + 100;
    const at = (now: number) =>
      createTokenService({ auth: stack.built.core.identity.auth, env: stack.env, now: () => now });
    const { token, expiresAt } = await at(issued).signDeviceToken(signed.claims);
    const claims = decodeJwt(token);
    const deadline = Date.parse(expiresAt);
    expect(claims.exp! * 1000).toBe(deadline);
    expect(claims.exp! - claims.iat!).toBe(DEVICE_TOKEN_TTL_SECONDS);
    const checked = await at(issued + offset + 20).verifyDeviceToken(token);
    expect(isDeepStrictEqual(checked, signed.claims)).toBe(true);
    expect(await at(deadline).verifyDeviceToken(token)).toBeNull();
  });

  it("accepts the currently approved generation on HTTP, clears stale request state and requires separate socket proof", async () => {
    const valid = await craft(fixturePayload(signed));
    const { identity } = stack.built.core;
    const req = {} as FastifyRequest;
    const claims = await identity.verifyDeviceAccessToken(valid);
    expect(claims !== null).toBe(true);
    expect(Object.keys(claims!).sort()).toEqual(["deviceId", "generation", "keyId", "organizationId"]);
    expect(isDeepStrictEqual(claims, signed.claims)).toBe(true);
    const checked = await guard(valid, "http", req);
    expect(checked?.deviceId).toBe(signed.claims.deviceId);
    expect(req.device?.ownerUserId).toBe(adminId);
    // A valid JWT admits the initial challenge. Only a matching socket
    // proof and hello may claim a connection or publish the device online.
    const socket = await guard(valid, "socket", req);
    expect(socket?.transport).toBe("socket");
    expect(req.device === socket && !!req.deviceSocketKey).toBe(true);
    const peer = await FakeDevice.open(stack.baseUrl, valid);
    try {
      expect((await peer.next(() => true)).type).toBe("socket.challenge");
      const current = await su.query("select status, current_connection_id from app.devices where id=$1", [
        signed.claims.deviceId,
      ]);
      expect(current.rows).toEqual([{ status: "offline", current_connection_id: null }]);
      expect(peer.pending("welcome")).toHaveLength(0);
    } finally {
      await peer.close();
    }
    for (const rejected of [
      signed.bootstrap,
      await admin.token(),
      (await identity.signModelProxyToken(proxyInput())).token,
    ]) {
      req.device = checked!;
      expect(await guard(rejected, "http", req)).toBeNull();
      expect(req.device).toBeUndefined();
      expect(req.deviceSocketKey).toBeUndefined();
    }
  });

  it("rejects partial, malformed, expired, overlong and other-class claims even when correctly signed", async () => {
    const valid = fixturePayload(signed);
    const { identity } = stack.built.core;
    expect((await identity.verifyDeviceAccessToken(await craft(valid))) !== null).toBe(true);
    for (const change of [
      { generation: undefined },
      { keyId: undefined },
      { keyId: "x".repeat(64) },
      { generation: 0 },
      { generation: 1.5 },
      { generation: 2147483648 },
      { generation: "1" },
      { generation: null },
      { keyId: null },
      { iat: valid.iat - 1 },
      { iat: valid.iat + 10, exp: valid.exp + 10 },
      { iat: valid.iat - 700, exp: valid.iat - 100 },
      { aud: "ocw:model-proxy" },
      { aud: ["ocw:device-link"] },
      { typ: "user" },
      { iss: "https://another.test" },
      { owner: randomUUID() },
    ]) {
      const token = await craft({ ...valid, ...change });
      expect((await identity.verifyDeviceAccessToken(token)) === null, Object.keys(change).join("+")).toBe(
        true,
      );
      expect((await guard(token)) === null).toBe(true);
    }
  });

  it("checks membership and device.link again even on a reused request", async () => {
    const request = {} as FastifyRequest;
    const token = await craft(fixturePayload(signed));
    expect((await guard(token, "http", request))?.deviceId).toBe(signed.claims.deviceId);
    // "everyone" applies to people and agents. A device has its own resolver
    // branch, so exercise its denial directly and change the actual owner row below.
    const perms = createPermissionService(stack.built.core);
    const refusal = vi.spyOn(perms, "decide").mockResolvedValueOnce({ allowed: false });
    try {
      expect((await authenticateDeviceJwt(stack.built.core, perms, request, token, "http")) === null).toBe(
        true,
      );
      expect(refusal).toHaveBeenCalledWith(
        expect.anything(),
        { kind: "device", deviceId: signed.claims.deviceId },
        "device.link",
      );
      expect(request.device).toBeUndefined();
    } finally {
      refusal.mockRestore();
    }
    expect((await guard(token, "http", request))?.deviceId).toBe(signed.claims.deviceId);
    await su.query("update app.org_members set deactivated_at=now() where user_id=$1", [adminId]);
    try {
      expect((await guard(token, "http", request)) === null).toBe(true);
      expect(request.device).toBeUndefined();
    } finally {
      await su.query("update app.org_members set deactivated_at=null where user_id=$1", [adminId]);
    }
  });

  it("rejects a pre-upgrade JWT before and after pairing and rejects the replaced key", async () => {
    const original = await pairLegacyDevice(stack, admin, "Upgrading fixture");
    const { token: previous } = await stack.built.core.identity.signUnboundDeviceAccessToken({
      deviceId: original.deviceId,
      organizationId: orgId,
    });
    expect((await guard(previous)) === null).toBe(true);
    const upgraded = await pairSignedDevice(stack, admin, { intent: "upgrade", deviceId: original.deviceId });
    const req = {} as FastifyRequest;
    const token = await craft(fixturePayload(upgraded));
    expect((await guard(token, "http", req))?.deviceId).toBe(original.deviceId);
    expect((await guard(previous, "http", req)) === null).toBe(true);
    expect(req.device).toBeUndefined();
    const replacement = await pairSignedDevice(stack, admin, {
      intent: "replace_lost_key",
      deviceId: original.deviceId,
    });
    const next = fixturePayload(replacement);
    expect(next.generation).toBe(2);
    expect((await guard(token)) === null).toBe(true);
    for (const change of [{ generation: 1 }, { keyId: upgraded.claims.keyId }, { org: randomUUID() }]) {
      expect((await guard(await craft({ ...next, ...change }))) === null).toBe(true);
    }
    expect((await guard(await craft(next)))?.deviceId).toBe(original.deviceId);
    await su.query("update app.devices set revoked_at=now() where id=$1", [original.deviceId]);
    expect((await guard(await craft(next))) === null).toBe(true);
  });
});

describe("model-proxy JWTs are their own credential class (07.18.1 D-04)", () => {
  it("signs a 12-hour model-proxy token whose strict claims bind session, device, organization and runtime", async () => {
    const { identity } = stack.built.core;
    const input = proxyInput();
    const before = Date.now();
    const proxy = await identity.signModelProxyToken(input);
    const decoded = decodeJwt(proxy.token);
    expect(decoded.aud).toBe(MODEL_PROXY_TOKEN_AUDIENCE);
    expect(decoded.exp! - decoded.iat!).toBe(MODEL_PROXY_TOKEN_TTL_SECONDS);
    expect(decodeProtectedHeader(proxy.token).alg).toBe("EdDSA");
    const ttl = new Date(proxy.expiresAt).getTime() - before;
    expect(ttl).toBeGreaterThan((MODEL_PROXY_TOKEN_TTL_SECONDS - 5) * 1000);
    expect(ttl).toBeLessThanOrEqual((MODEL_PROXY_TOKEN_TTL_SECONDS + 1) * 1000);
    expect(await identity.verifyModelProxyToken(proxy.token)).toMatchObject({
      use: "session",
      sub: input.subject,
      dev: input.deviceId,
      org: orgId,
      rt: "claude-code",
      typ: "model_proxy",
    });
    // Two credentials for the same session are never the same string (renewal, D-04).
    const again = await identity.signModelProxyToken(input);
    expect(again.token).not.toBe(proxy.token);
    expect(decodeJwt(again.token).jti).not.toBe(decoded.jti);
  });

  it("a model-proxy token is never a device or user token, and neither is ever a model-proxy token", async () => {
    const { identity } = stack.built.core;
    const proxy = await identity.signModelProxyToken(proxyInput());
    expect(await identity.verifyDeviceAccessToken(proxy.token)).toBeNull();
    expect(await identity.verifyAccessToken(proxy.token)).toBeNull();
    expect((await admin.request("GET", "/api/v1/me", undefined, bearer(proxy.token))).status).toBe(401);

    const device = await identity.signDeviceAccessToken(signed.claims);
    expect(isDeepStrictEqual(await identity.verifyDeviceAccessToken(device.token), signed.claims)).toBe(true);
    expect(await identity.verifyModelProxyToken(device.token)).toBeNull();
    expect(await identity.verifyModelProxyToken(await admin.token())).toBeNull();

    // The model-proxy audience on a token without the model-proxy claims (typ, dev, rt, use, jti) never parses.
    const crafted = await craft({
      sub: randomUUID(),
      org: orgId,
      typ: "device",
      aud: MODEL_PROXY_TOKEN_AUDIENCE,
      iss: decodeJwt(proxy.token).iss,
      iat: nowSeconds(),
      exp: nowSeconds() + 300,
    });
    expect(await identity.verifyModelProxyToken(crafted)).toBeNull();
  });

  it("an expired or tampered model-proxy token is refused; a catalog token names its device", async () => {
    const { identity } = stack.built.core;
    // Signed by a token service whose clock is one TTL and a minute behind: already expired for the verifier.
    const late = createTokenService({
      auth: identity.auth,
      env: stack.env,
      now: () => Date.now() - (MODEL_PROXY_TOKEN_TTL_SECONDS + 60) * 1000,
    });
    const expired = await late.signModelProxyToken(proxyInput());
    expect(decodeJwt(expired.token).exp! * 1000).toBeLessThan(Date.now());
    expect(await identity.verifyModelProxyToken(expired.token)).toBeNull();

    const valid = await identity.signModelProxyToken(proxyInput());
    const tampered = `${valid.token.slice(0, -2)}${valid.token.at(-2) === "A" ? "B" : "A"}${valid.token.slice(-1)}`;
    expect(await identity.verifyModelProxyToken(tampered)).toBeNull();
    expect(await identity.verifyModelProxyToken(valid.token)).not.toBeNull();

    const deviceId = randomUUID();
    const catalog = await identity.signModelProxyToken(
      proxyInput({ use: "catalog", subject: deviceId, deviceId, runtime: "codex" }),
    );
    expect(await identity.verifyModelProxyToken(catalog.token)).toMatchObject({
      use: "catalog",
      sub: deviceId,
      dev: deviceId,
      rt: "codex",
    });
  });
});

describe("Bearer access JWTs on REST (AUTH-06, D-01)", () => {
  it("every user route accepts Authorization: Bearer <jwt> without a cookie; audit rows carry the JWT's sid", async () => {
    const token = await admin.token();
    const { sid } = decodeJwt(token) as { sid: string };

    const me = await admin.request("GET", "/api/v1/me", undefined, bearer(token));
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ user: { id: adminId }, organization: { id: orgId }, sessionId: sid });
    for (const path of ["/api/v1/channels", "/api/v1/members", "/api/v1/work-sessions"]) {
      expect((await admin.request("GET", path, undefined, bearer(token))).status, path).toBe(200);
    }
    // Without any credential the same routes answer 401 (the Bearer is what authenticated them).
    expect((await admin.request("GET", "/api/v1/me", undefined, { noCookies: true })).status).toBe(401);

    const created = await admin.request("POST", "/api/v1/channels", { name: "bearer-made" }, bearer(token));
    expect(created.status).toBe(200);
    const row = await su.query(
      "select session_id, user_id from app.audit_events where action = 'channel.created' and resource_id = $1",
      [created.body!.id],
    );
    expect(row.rows).toEqual([{ session_id: sid, user_id: adminId }]);

    // The web keeps the cookie for REST.
    expect((await admin.request("GET", "/api/v1/me")).status).toBe(200);
  });

  it("tampered, expired and other-audience tokens are rejected; a crafted valid token is accepted", async () => {
    const token = await admin.token();
    const claims = decodeJwt(token) as Record<string, unknown>;
    const { iss, sub, sid, org, ck } = claims;
    const base = { sub, sid, org, ck, iss };

    // Control: the crafting path itself yields an acceptable token.
    const valid = await craft({ ...base, aud: iss, iat: nowSeconds(), exp: nowSeconds() + 300 });
    expect((await admin.request("GET", "/api/v1/me", undefined, bearer(valid))).status).toBe(200);

    const tampered = `${token.slice(0, -2)}${token.at(-2) === "A" ? "B" : "A"}${token.slice(-1)}`;
    const expired = await craft({ ...base, aud: iss, iat: nowSeconds() - 1200, exp: nowSeconds() - 600 });
    const otherAudience = await craft({
      ...base,
      aud: "https://elsewhere.example",
      iat: nowSeconds(),
      exp: nowSeconds() + 300,
    });
    for (const [name, bad] of Object.entries({ tampered, expired, otherAudience })) {
      expect((await admin.request("GET", "/api/v1/me", undefined, bearer(bad))).status, name).toBe(401);
      expect(await stack.built.core.identity.verifyAccessToken(bad), name).toBeNull();
    }
    // A failed Bearer JWT never falls back to the cookie that came with it.
    expect(
      (
        await admin.request("GET", "/api/v1/me", undefined, {
          headers: { authorization: `Bearer ${tampered}` },
        })
      ).status,
    ).toBe(401);
  });

  it("device tokens and user tokens cannot be used in place of each other", async () => {
    const { identity } = stack.built.core;
    const { deviceId, keyId, generation } = signed.claims;
    const before = Date.now();
    const device = await identity.signDeviceAccessToken(signed.claims);
    const claims = decodeJwt(device.token);
    expect(claims.keyId === keyId).toBe(true);
    expect(claims).toMatchObject({
      sub: deviceId,
      org: orgId,
      typ: "device",
      aud: "ocw:device-link",
      iss: stack.env.OCW_PUBLIC_API_URL,
      generation,
    });
    expect(claims.exp! - claims.iat!).toBe(DEVICE_TOKEN_TTL_SECONDS);
    expect(decodeProtectedHeader(device.token).alg).toBe("EdDSA");
    const ttl = new Date(device.expiresAt).getTime() - before;
    expect(ttl).toBeGreaterThan((DEVICE_TOKEN_TTL_SECONDS - 5) * 1000);
    expect(ttl).toBeLessThanOrEqual((DEVICE_TOKEN_TTL_SECONDS + 1) * 1000);

    expect(isDeepStrictEqual(await identity.verifyDeviceAccessToken(device.token), signed.claims)).toBe(true);
    expect((await admin.request("GET", "/api/v1/me", undefined, bearer(device.token))).status).toBe(401);
    expect(await identity.verifyAccessToken(device.token)).toBeNull();

    const user = await admin.token();
    expect(await identity.verifyDeviceAccessToken(user)).toBeNull();
    // A device-audience token shaped like a user token is still not a user token (strict claims, typ).
    const { iss, sub, sid, org, ck } = decodeJwt(user) as Record<string, unknown>;
    const mixed = await craft({
      sub,
      sid,
      org,
      ck,
      iss,
      typ: "device",
      aud: iss,
      iat: nowSeconds(),
      exp: nowSeconds() + 300,
    });
    expect(await identity.verifyAccessToken(mixed)).toBeNull();
  });

  it("a revoked session's unexpired JWT is rejected immediately; so is a deactivated member's", async () => {
    const second = new TestClient(stack.baseUrl);
    expect(
      (
        await second.request("POST", "/api/auth/sign-in/email", {
          email: ADMIN.email,
          password: ADMIN.password,
        })
      ).status,
    ).toBe(200);
    const token = await second.token();
    const { sid } = decodeJwt(token) as { sid: string };
    expect((await second.request("GET", "/api/v1/me", undefined, bearer(token))).status).toBe(200);
    await stack.built.core.realtime.publishRevocation({ sessionIds: [sid], reason: "session_revoked" });
    expect((await second.request("GET", "/api/v1/me", undefined, bearer(token))).status).toBe(401);
    // Another session of the same user is unaffected.
    expect((await admin.request("GET", "/api/v1/me", undefined, bearer(await admin.token()))).status).toBe(
      200,
    );

    const memberToken = await member.token();
    expect((await member.request("GET", "/api/v1/me", undefined, bearer(memberToken))).status).toBe(200);
    await su.query("update app.org_members set deactivated_at = now() where user_id = $1", [memberId]);
    try {
      expect((await member.request("GET", "/api/v1/me", undefined, bearer(memberToken))).status).toBe(401);
    } finally {
      await su.query("update app.org_members set deactivated_at = null where user_id = $1", [memberId]);
    }
  });

  it("an unknown kid triggers one JWKS refetch per cooldown window", async () => {
    const getJwks = vi.fn(() => stack.built.core.identity.auth.api.getJwks());
    let clock = 1_000_000;
    const auth: TokenAuth = {
      api: { getJwks, signJWT: async () => ({ token: "unused" }) },
    };
    const tokens = createTokenService({
      auth,
      env: stack.env,
      now: () => clock,
    });
    const good = await admin.token();
    expect(await tokens.verifyUserToken(good)).not.toBeNull();
    expect(getJwks).toHaveBeenCalledTimes(1);

    // Same signature input but a kid we never issued: one refetch, then the cooldown holds.
    const [h, p, s] = good.split(".");
    const header = JSON.parse(Buffer.from(h!, "base64url").toString()) as Record<string, unknown>;
    const forged = (kid: string) =>
      `${Buffer.from(JSON.stringify({ ...header, kid })).toString("base64url")}.${p}.${s}`;
    expect(await tokens.verifyUserToken(forged("unknown-1"))).toBeNull();
    expect(getJwks).toHaveBeenCalledTimes(2);
    expect(await tokens.verifyUserToken(forged("unknown-2"))).toBeNull();
    expect(getJwks).toHaveBeenCalledTimes(2);
    clock += 30_000;
    expect(await tokens.verifyUserToken(forged("unknown-3"))).toBeNull();
    expect(getJwks).toHaveBeenCalledTimes(3);
  });

  it("JWKS rotation: after the keys are replaced the verifier refetches once and accepts the new kid", async () => {
    const before = await admin.token();
    expect((await admin.request("GET", "/api/v1/me", undefined, bearer(before))).status).toBe(200);
    const spy = vi.spyOn(stack.built.core.identity.auth.api, "getJwks");
    try {
      await su.query("delete from auth.jwks");
      const after = await admin.token(); // better-auth mints a fresh key lazily
      expect(decodeProtectedHeader(after).kid).not.toBe(decodeProtectedHeader(before).kid);
      expect((await admin.request("GET", "/api/v1/me", undefined, bearer(after))).status).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);
      // The old key is gone from the JWKS: its tokens no longer verify.
      expect((await admin.request("GET", "/api/v1/me", undefined, bearer(before))).status).toBe(401);
    } finally {
      spy.mockRestore();
    }
  });
});
