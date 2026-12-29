import { randomUUID } from "node:crypto";
import {
  AccessTokenClaims,
  BoundDeviceTokenClaims,
  DEVICE_ISSUANCE_MARGIN_MS,
  DEVICE_TOKEN_AUDIENCE,
  type DeviceAccessToken,
  DeviceTokenClaims,
  MODEL_PROXY_TOKEN_AUDIENCE,
  MODEL_PROXY_TOKEN_TTL_SECONDS,
  type ModelProxyCredential,
  ModelProxyTokenClaims,
  type ModelProxyUse,
  type RuntimeId,
  UnboundDeviceTokenClaims,
} from "@ocw/contracts";
import {
  createLocalJWKSet,
  type JSONWebKeySet,
  type JWTPayload,
  type JWTVerifyGetKey,
  jwtVerify,
} from "jose";
import type { Env } from "../../config/env";
import type { Auth } from "./auth";

/** Device JWT lifetime: the daemon exchanges its device token for one before each Device Link connect. */
export const DEVICE_TOKEN_TTL_SECONDS = 600;
/** At most one JWKS refetch per cooldown window for tokens whose `kid` is unknown (T-02-08-06). */
export const JWKS_REFETCH_COOLDOWN_MS = 30_000;

/** The better-auth server API surface the token service needs (narrow, so tests can count JWKS fetches). */
export interface TokenAuth {
  api: {
    getJwks: () => Promise<unknown>;
    signJWT: (input: { body: { payload: Record<string, unknown> } }) => Promise<{ token: string }>;
  };
}

export interface DeviceSubject {
  deviceId: string;
  organizationId: string;
}
export type BoundDeviceSubject = DeviceSubject & Pick<BoundDeviceTokenClaims, "keyId" | "generation">;
export type VerifiedDeviceSubject = DeviceSubject | BoundDeviceSubject;

export interface TokenService {
  /** User access JWT → its claims; null when the signature, issuer, audience, expiry or claims are wrong. */
  verifyUserToken(token: string): Promise<AccessTokenClaims | null>;
  /** 10-minute device JWT (aud `ocw:device-link`, `typ: "device"`); never accepted as a user token. */
  signDeviceToken(input: BoundDeviceSubject): Promise<DeviceAccessToken>;
  signUnboundDeviceToken(input: DeviceSubject): Promise<DeviceAccessToken>;
  verifyDeviceToken(token: string): Promise<VerifiedDeviceSubject | null>;
  /**
   * 07.18.1 (D-04, D-05, ADR-0057): a 12-hour model-proxy JWT (aud `ocw:model-proxy`, `typ: "model_proxy"`) for one
   * session (`use: "session"`, `subject` = the session id) or one device's catalog (`use: "catalog"`, `subject` = the
   * device id), bound to the device it is sent to, its organization and the runtime it serves. Minted at send time for
   * the frame actually sent; never stored, never logged, never an account credential.
   */
  signModelProxyToken(input: ModelProxyTokenInput): Promise<ModelProxyCredential>;
  /**
   * Model-proxy JWT → its strict claims; null for a user or device token and every invalid or expired token.
   * `expiredForSeconds` (ADR-0178) still reads one that expired at most that long ago: only the proxy asks for it, and
   * decides itself (from `exp`) that nothing but a turn dispatched before the expiry may use it.
   */
  verifyModelProxyToken(token: string, expiredForSeconds?: number): Promise<ModelProxyTokenClaims | null>;
}

/** What a model-proxy credential is bound to (D-04). */
export interface ModelProxyTokenInput {
  epoch?: string | null;
  owner?: string;
  use: ModelProxyUse;
  /** The session id (`use: "session"`) or the device id (`use: "catalog"`). */
  subject: string;
  deviceId: string;
  organizationId: string;
  runtime: RuntimeId;
}

/**
 * AUTH-06 verifier (research Pattern 5): `jose` against an in-process copy of our own JWKS, so a request
 * never pays a database round-trip for the signature (better-auth's server-side verify loads every key per
 * call). A token signed with a key the cache does not know (rotation) triggers ONE refetch; further unknown
 * kids wait for the cooldown. Tokens are never logged.
 */
export function createTokenService(deps: {
  auth: Auth | TokenAuth;
  env: Pick<Env, "OCW_PUBLIC_API_URL">;
  now?: () => number;
  refetchCooldownMs?: number;
}): TokenService {
  const auth = deps.auth as TokenAuth;
  const now = deps.now ?? Date.now;
  const cooldownMs = deps.refetchCooldownMs ?? JWKS_REFETCH_COOLDOWN_MS;
  const issuer = deps.env.OCW_PUBLIC_API_URL;
  let keySet: Promise<JWTVerifyGetKey> | null = null;
  let lastRefetch = Number.NEGATIVE_INFINITY;

  const load = (): Promise<JWTVerifyGetKey> => {
    const p = auth.api.getJwks().then((jwks) => createLocalJWKSet(jwks as JSONWebKeySet));
    // A failed load is retried by the next verification instead of being cached.
    p.catch(() => {
      if (keySet === p) keySet = null;
    });
    keySet = p;
    return p;
  };

  async function verify(token: string, audience: string, clockTolerance = 0): Promise<JWTPayload | null> {
    const options = { issuer, audience, algorithms: ["EdDSA"], clockTolerance };
    try {
      const used = keySet ?? load();
      try {
        return (await jwtVerify(token, await used, options)).payload;
      } catch (err) {
        if ((err as { code?: unknown }).code !== "ERR_JWKS_NO_MATCHING_KEY") throw err;
        // A concurrent verification may already have refetched; otherwise refetch once per cooldown.
        let next = keySet;
        if (!next || next === used) {
          if (now() - lastRefetch < cooldownMs) return null;
          lastRefetch = now();
          next = load();
        }
        return (await jwtVerify(token, await next, options)).payload;
      }
    } catch {
      return null;
    }
  }

  async function issueDevice(
    subject: DeviceSubject,
    key?: Pick<BoundDeviceSubject, "keyId" | "generation">,
  ): Promise<DeviceAccessToken> {
    // Keep the exact signed lifetime and advertise its actual expiry. A second
    // replica can then check iat strictly even across a whole-second boundary.
    const iat = Math.floor((now() - (key ? DEVICE_ISSUANCE_MARGIN_MS : 0)) / 1000);
    const exp = iat + DEVICE_TOKEN_TTL_SECONDS;
    const schema = key ? BoundDeviceTokenClaims : UnboundDeviceTokenClaims;
    const claims = schema.safeParse({
      sub: subject.deviceId,
      org: subject.organizationId,
      typ: "device",
      aud: DEVICE_TOKEN_AUDIENCE,
      iss: issuer,
      iat,
      exp,
      ...key,
    });
    if (!claims.success) throw new Error("Invalid device identity");
    const { token } = await auth.api.signJWT({ body: { payload: claims.data } });
    return { token, expiresAt: new Date(exp * 1000).toISOString() };
  }

  return {
    async verifyUserToken(token) {
      const payload = await verify(token, issuer);
      if (!payload) return null;
      // Strict: a device token (typ, other aud) or any unexpected claim never parses as a user token.
      const claims = AccessTokenClaims.safeParse(payload);
      return claims.success ? claims.data : null;
    },

    signDeviceToken(input) {
      return issueDevice(input, { keyId: input.keyId, generation: input.generation });
    },

    signUnboundDeviceToken(input) {
      if ("keyId" in input || "generation" in input) throw new Error("Expected an unbound device");
      return issueDevice(input);
    },

    async verifyDeviceToken(token) {
      const payload = await verify(token, DEVICE_TOKEN_AUDIENCE);
      if (!payload) return null;
      const claims = DeviceTokenClaims.safeParse(payload);
      if (!claims.success) return null;
      const c = claims.data;
      const current = Math.floor(now() / 1000);
      if (c.exp - c.iat !== DEVICE_TOKEN_TTL_SECONDS || c.iat > current || c.exp <= current) return null;
      const subject = { deviceId: c.sub, organizationId: c.org };
      return "keyId" in c ? { ...subject, keyId: c.keyId, generation: c.generation } : subject;
    },

    async signModelProxyToken({ use, subject, deviceId, organizationId, runtime, epoch, owner }) {
      const iat = Math.floor(now() / 1000);
      const exp = iat + MODEL_PROXY_TOKEN_TTL_SECONDS;
      const { token } = await auth.api.signJWT({
        body: {
          payload: {
            sub: subject,
            org: organizationId,
            dev: deviceId,
            rt: runtime,
            use,
            typ: "model_proxy",
            ...(use === "session" && epoch ? { epoch } : {}),
            ...(use === "session" && owner ? { owner } : {}),
            aud: MODEL_PROXY_TOKEN_AUDIENCE,
            // Each credential is distinct, so a renewed one is never the same string as the one it replaces.
            jti: randomUUID(),
            iat,
            exp,
          },
        },
      });
      return { token, expiresAt: new Date(exp * 1000).toISOString() };
    },

    async verifyModelProxyToken(token, expiredForSeconds = 0) {
      const payload = await verify(token, MODEL_PROXY_TOKEN_AUDIENCE, expiredForSeconds);
      if (!payload) return null;
      // Strict: a user or device token (other typ, aud or claims) never parses as a model-proxy token.
      const claims = ModelProxyTokenClaims.safeParse(payload);
      return claims.success ? claims.data : null;
    },
  };
}
