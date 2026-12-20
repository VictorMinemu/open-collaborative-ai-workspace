import { randomUUID } from "node:crypto";
import {
  DEVICE_ISSUANCE_MARGIN_MS,
  DEVICE_PROOF_AUDIENCE,
  DEVICE_PROOF_VERSION,
  DeviceAccessToken,
  DeviceExchangeChallenge,
  DeviceGrantCompletion,
  DevicePublicKey,
} from "@ocw/contracts";
import { deviceEnrollments, type Tx } from "@ocw/db";
import { and, eq, isNotNull } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import type { z } from "zod";
import { markDecided } from "../../authz";
import type { App, Core } from "../../core";
import { randomToken, sha256Hex } from "../../lib/crypto";
import { unauthorized } from "../../lib/errors";
import { createPermissionService } from "../organization";
import { bearerValue, lockLegacyDevice, lockLiveDevice, looksLikeJwt } from "./auth";
import { noStore, secure } from "./device-grant";
import { EXCHANGE_TTL_SECONDS, verifyStoredExchangeProof } from "./device-proof";
import { startLimitKey } from "./pairing";

export { bearerValue, looksLikeJwt } from "./auth";

const invalid = () => unauthorized("Invalid device token", "invalid_device_token");
const keyFor = (id: string) => `ocw:device:v1:exchange:${sha256Hex(id)}`;
const ChallengeRequest = DeviceExchangeChallenge.pick({
  organizationId: true,
  ownerUserId: true,
  clientId: true,
  deviceId: true,
  generation: true,
  fingerprint: true,
});
const ExchangeAnswer = DeviceGrantCompletion.extend({ publicKey: DevicePublicKey });

/** Never fall back to instance memory. A timed-out claim might have been consumed,
 * so the client must start over with a new nonce. */
async function shared<T>(core: Core, command: () => Promise<T>): Promise<T> {
  if (!core.bus.pub.isReady) throw invalid();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      command(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(invalid()), 1_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Echo only the caller's known context. A challenge has no authority and does
 * not reveal whether a tenant, owner, device or key exists. */
async function challenge(core: Core, input: z.infer<typeof ChallengeRequest>) {
  const lifetimeMs = EXCHANGE_TTL_SECONDS * 1000 - DEVICE_ISSUANCE_MARGIN_MS;
  const c = DeviceExchangeChallenge.parse({
    ...input,
    origin: new URL(core.env.OCW_PUBLIC_API_URL).origin,
    version: DEVICE_PROOF_VERSION,
    algorithm: "Ed25519",
    audience: DEVICE_PROOF_AUDIENCE,
    purpose: "exchange",
    challengeId: randomUUID(),
    nonce: randomToken(32),
    expiresAt: Date.now() + lifetimeMs,
  });
  const reserved = await shared(core, () =>
    core.bus.pub.set(keyFor(c.challengeId), JSON.stringify(c), {
      condition: "NX",
      expiration: { type: "PX", value: lifetimeMs },
    }),
  );
  if (reserved !== "OK") throw invalid();
  return c;
}

/** Every generation inherits the public client ID from the consumed owner approval.
 * Current key material comes from the device itself, including after a rotation. */
async function approvedClient(tx: Tx, c: DeviceExchangeChallenge, approvalId: string | null) {
  if (!approvalId) return false;
  const [approval] = await tx
    .select({ target: deviceEnrollments.targetDeviceId })
    .from(deviceEnrollments)
    .where(
      and(
        eq(deviceEnrollments.approvalId, approvalId),
        eq(deviceEnrollments.organizationId, c.organizationId),
        eq(deviceEnrollments.userId, c.ownerUserId),
        eq(deviceEnrollments.clientId, c.clientId),
        isNotNull(deviceEnrollments.consumedAt),
      ),
    )
    .for("share");
  return !!approval && (approval.target === null || approval.target === c.deviceId);
}

async function credential(core: Core, req: FastifyRequest) {
  if (req.headers.authorization !== undefined || !secure(req, core)) throw invalid();
  const parsed = ExchangeAnswer.safeParse(req.body);
  if (!parsed.success) throw invalid();
  const body = parsed.data;
  const raw = await shared(core, () => core.bus.pub.getDel(keyFor(body.challengeId)));
  const signed = verifyStoredExchangeProof(raw, new URL(core.env.OCW_PUBLIC_API_URL).origin, body);
  if (!signed) throw invalid();
  return { signed, publicKey: body.publicKey };
}

/**
 * ADR-0104 transition mode: an unbound device's `ocwd_` token (Bearer, no body) → an unbound 10-minute device JWT,
 * exactly v0.6.8's exchange. Never for a bound, upgraded or revoked device. Warned and audited on every use (ids only).
 */
async function legacyExchange(
  core: Core,
  perms: ReturnType<typeof createPermissionService>,
  req: FastifyRequest,
) {
  const token = bearerValue(req.headers);
  // v0.6.8 sent the token alone. A body belongs to the signed exchange and is never mixed with a bearer.
  if (!core.env.OCW_ACCEPT_LEGACY_DEVICE_TOKEN || !token || looksLikeJwt(token) || req.body !== undefined)
    throw invalid();
  const tokenHash = sha256Hex(token);
  const found = await core.db.lookups.legacyDeviceByTokenHash(tokenHash);
  if (!found) throw invalid();
  const { deviceId, organizationId } = found;
  const issued = await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const current = await lockLegacyDevice(tx, perms, deviceId);
    if (!current || current.tokenHash !== tokenHash) throw invalid();
    const access = await core.identity.signUnboundDeviceAccessToken({ deviceId, organizationId });
    await core.audit.record(tx, {
      action: "device.legacy_token_used",
      resourceType: "device",
      resourceId: deviceId,
      actorKind: "device",
      actorId: deviceId,
      deviceId,
      userId: null,
      result: "success",
    });
    return { access, ownerUserId: current.ownerUserId };
  });
  req.log.warn(
    { deviceId },
    "device admitted with its legacy device token (OCW_ACCEPT_LEGACY_DEVICE_TOKEN); upgrade it in Settings › Devices",
  );
  markDecided(req);
  req.device = { deviceId, organizationId, ownerUserId: issued.ownerUserId };
  return issued.access;
}

export function registerDeviceTokenRoute(app: App, core: Core): void {
  const perms = createPermissionService(core);
  app.register(async (raw) => {
    const scope = raw as App;
    scope.addHook("onRequest", async (req, reply) => {
      noStore(reply);
      if (req.url.includes("?")) throw invalid();
    });
    scope.setErrorHandler((error, _req, reply) => {
      noStore(reply);
      const code = (error as { statusCode?: number }).statusCode;
      const status = code === 413 || code === 429 ? code : 401;
      const { message, code: reason } = invalid();
      return reply.status(status).send({ error: { code: reason, message } });
    });

    scope.post(
      "/devices/challenge",
      {
        config: {
          authz: "public",
          rateLimit: {
            max: 60,
            timeWindow: "1 minute",
            keyGenerator: (req: FastifyRequest) => startLimitKey(req.ip),
          },
        },
        bodyLimit: 2048,
        schema: { tags: ["device"], body: ChallengeRequest, response: { 200: DeviceExchangeChallenge } },
      },
      async (req) => {
        if (!secure(req, core) || req.headers.authorization !== undefined) throw invalid();
        return challenge(core, req.body);
      },
    );

    scope.post(
      "/devices/token",
      {
        config: {
          authz: "device",
          rateLimit: {
            max: 60,
            timeWindow: "1 minute",
            keyGenerator: (req: FastifyRequest) => startLimitKey(req.ip),
          },
        },
        bodyLimit: 2048,
        schema: { tags: ["device"], response: { 200: DeviceAccessToken } },
      },
      async (req) => {
        if (req.headers.authorization !== undefined) return legacyExchange(core, perms, req);
        const { signed, publicKey } = await credential(core, req);
        const { organizationId, ownerUserId, deviceId } = signed;
        const issued = await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
          const current = await lockLiveDevice(tx, perms, deviceId);
          if (!current || current.ownerUserId !== ownerUserId) throw invalid();
          if (
            current.keyId !== signed.fingerprint ||
            current.publicKey !== publicKey ||
            current.generation !== signed.generation ||
            !(await approvedClient(tx, signed, current.approvalId)) ||
            signed.expiresAt <= Date.now()
          )
            throw invalid();
          const access = await core.identity.signDeviceAccessToken({
            deviceId,
            organizationId,
            keyId: current.keyId,
            generation: current.generation,
          });
          await core.audit.record(tx, {
            action: "device.token_issued",
            resourceType: "device",
            resourceId: deviceId,
            actorKind: "device",
            actorId: deviceId,
            deviceId,
            userId: ownerUserId,
            result: "success",
            metadata: { generation: current.generation },
          });
          if (signed.expiresAt <= Date.now()) throw invalid();
          return access;
        });
        markDecided(req);
        req.device = { deviceId, organizationId, ownerUserId };
        return issued;
      },
    );
  });
}
