import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { isDeepStrictEqual } from "node:util";
import {
  DEVICE_GRANT_SECONDS,
  DEVICE_PROOF_AUDIENCE,
  DeviceBootstrapToken,
  DeviceEnrollmentChallenge,
  DeviceFingerprint,
  DeviceGrantApprovalExpired,
  DeviceGrantBinding,
  DeviceGrantCompletion,
  type DeviceGrantError,
  DeviceGrantRecoveryCompletion,
  DeviceGrantRecoveryRequest,
  DeviceGrantReview,
  DeviceGrantStartRequest,
  type DeviceGrantStartResponse,
  type DeviceGrantTokenRequest,
  type DeviceGrantTokenResponse,
  DeviceLegacyUpgradeStart,
  DevicePlatform,
  DevicePublicKey,
  DeviceRecoveryChallenge,
  DeviceRotationChallenge,
  DeviceRotationProof,
  formatUserCode,
  normalizeUserCode,
  PAIRING_INTERVAL_SECONDS,
  PAIRING_SLOW_DOWN_STEP_SECONDS,
  PAIRING_TTL_SECONDS,
  type PairingRequestView,
} from "@ocw/contracts";
import { deviceEnrollments, devices, type Tx } from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, type Core, tenant } from "../../core";
import { randomToken, sha256Hex } from "../../lib/crypto";
import { badRequest, conflict, HttpError, notFound, unauthorized } from "../../lib/errors";
import { privatePerson } from "../identity";
import type { PermissionService } from "../organization";
import {
  authenticateDeviceJwt,
  bearerValue,
  lockLegacyDevice,
  looksLikeJwt,
  type VerifiedDeviceHttp,
} from "./auth";
import {
  invalidDeviceGrant,
  recoverDeviceIdentity,
  rotateDeviceIdentity,
  rotationAuthority,
} from "./device-identity";
import { deviceKeyFingerprint, verifyEnrollmentProof, verifyRecoveryProof } from "./device-proof";
import { claimTypedCode, enrollWithCodeHash } from "./enroll";
import { retireDeviceGeneration } from "./hub";
import type { OfflineCheck } from "./session-reconciliation";

const formType = "application/x-www-form-urlencoded";
const isLoopback = (address: string) => {
  const ip = address.replace(/^::ffff:/iu, "");
  return ip === "::1" || (isIP(ip) === 4 && ip.startsWith("127."));
};
export function secure(req: FastifyRequest, core: Core) {
  const api = new URL(core.env.OCW_PUBLIC_API_URL);
  const web = new URL(core.env.OCW_PUBLIC_WEB_URL);
  if (api.protocol === "https:" && web.protocol === "https:") return req.protocol === "https";
  const local = (url: URL) =>
    url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  return (
    local(api) &&
    local(web) &&
    isLoopback(req.ip) &&
    isLoopback(req.socket.remoteAddress ?? "") &&
    ["localhost", "127.0.0.1", "[::1]"].includes(req.hostname)
  );
}
export function noStore(reply: FastifyReply) {
  reply.header("cache-control", "no-store").header("pragma", "no-cache");
}
export const isGrantForm = (req: FastifyRequest) =>
  req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() === formType;
const invalid = () => badRequest("Invalid device authorization request", "invalid_request");
const missing = () => notFound("This code is not valid or has expired", "pairing_not_found");
const decided = () => conflict("This pairing was already approved or denied", "already_decided");
const unavailable = () =>
  new HttpError(503, "temporarily_unavailable", "Device authorization is unavailable");

/** Encapsulated on the public start and token routes. Never echo validation input. */
export function registerGrantForms(scope: App, core: Core) {
  scope.addHook("onRequest", async (req, reply) => {
    if (!isGrantForm(req)) return;
    noStore(reply);
    if (
      !secure(req, core) ||
      req.url.includes("?") ||
      req.headers.authorization !== undefined ||
      !/^application\/x-www-form-urlencoded(?:\s*;\s*charset=(?:utf-8|"utf-8"))?$/iu.test(
        req.headers["content-type"] ?? "",
      )
    )
      throw invalid();
  });
  scope.addContentTypeParser(formType, { parseAs: "string", bodyLimit: 4096 }, (_req, body, done) => {
    if (typeof body !== "string" || /%(?![a-f\d]{2})|\uFFFD/iu.test(body)) return done(invalid());
    const fields = new Map<string, string>();
    for (const [key, value] of new URLSearchParams(body)) {
      if (!/^[a-z_]{1,32}$/u.test(key) || fields.has(key) || fields.size >= 8 || value.includes("\uFFFD"))
        return done(invalid());
      fields.set(key, value);
    }
    done(null, Object.fromEntries(fields));
  });
  scope.setErrorHandler((error, req, reply) => {
    if (!isGrantForm(req)) throw error;
    noStore(reply);
    const code = (error as { statusCode?: number }).statusCode ?? 503;
    const status = code >= 500 ? 503 : code === 413 || code === 429 ? code : 400;
    return reply
      .status(status)
      .send({ error: status === 503 || status === 429 ? "temporarily_unavailable" : "invalid_request" });
  });
}

const RotationStart = z.strictObject({ publicKey: DevicePublicKey });
const RotationEnd = DeviceGrantCompletion.extend({ proof: DeviceRotationProof });
const RotationRecord = z.strictObject({ challenge: DeviceRotationChallenge, publicKey: DevicePublicKey });
const rotationKey = (device: VerifiedDeviceHttp, id: string) =>
  `ocw:device:v1:rotation:${sha256Hex([device.organizationId, device.deviceId, device.generation, id].join(":"))}`;

const LegacyUpgradeRecord = z.strictObject({
  challenge: DeviceEnrollmentChallenge,
  publicKey: DevicePublicKey,
});
// Scoped to the presenting token: another device cannot burn this device's challenge.
const legacyUpgradeKey = (tokenHash: string, challengeId: string) =>
  `ocw:device:v1:legacy-upgrade:${sha256Hex(`${tokenHash}:${challengeId}`)}`;

const RecordV1 = z.strictObject({
  version: z.literal(1),
  request: DeviceGrantStartRequest,
  codeHash: DeviceFingerprint,
  userCodeHash: DeviceFingerprint,
  requestIp: z.string().max(64),
  createdAt: z.int().positive(),
  expiresAt: z.int().positive(),
  status: z.enum(["pending", "approved", "denied", "issued"]),
  typedOwner: z.strictObject({ organizationId: z.uuid(), userId: z.uuid() }).optional(),
  review: DeviceGrantReview.optional(),
  approvedName: z.string().min(1).max(80).optional(),
});
type RecordV1 = z.infer<typeof RecordV1>;
type Stored = { key: string; raw: string; record: RecordV1 };
const pendingKey = (digest: string) => `ocw:pair:v1:dc:${digest}`;
const codeHashOf = (approvalId: string) => sha256Hex(`ocw:device-approval:v1:${approvalId}`);

// The old servers understand neither this key nor its pointer. Reserve codes in the same
// namespace so a rolling deployment cannot show a different machine for the same human code.
const CREATE = `
if redis.call('exists',KEYS[1],KEYS[2],KEYS[3]) ~= 0 then return 0 end
redis.call('set',KEYS[1],ARGV[1],'EX',ARGV[3])
redis.call('set',KEYS[2],ARGV[2],'EX',ARGV[3])
redis.call('hset',KEYS[3],'interval',ARGV[4],'next',ARGV[5])
redis.call('expire',KEYS[3],ARGV[3])
return 1
`;
const CHANGE = `
if redis.call('get',KEYS[1]) ~= ARGV[1] or redis.call('pttl',KEYS[1]) <= 0 then return 0 end
redis.call('set',KEYS[1],ARGV[2],'KEEPTTL')
return 1
`;
// The poll clock has a separate key. A legitimate poll cannot race a human decision by
// rewriting its record, nor can it destroy the exact value needed for rollback.
const pollKey = (digest: string) => `ocw:pair:v1:poll:${digest}`;
const recoveryKey = (challengeId: string) => `ocw:pair:v1:recovery:${sha256Hex(challengeId)}`;
const grantKey = (accessToken: string) => `ocw:pair:v1:grant:${sha256Hex(accessToken)}`;
const POLL_INTERVAL = `
if redis.call('pttl',KEYS[1]) <= 0 then return -1 end
local state = redis.call('hmget',KEYS[1],'interval','next')
local interval,deadline,now = tonumber(state[1]),tonumber(state[2]),tonumber(ARGV[1])
if not interval or interval < tonumber(ARGV[2]) or not deadline then return -1 end
local slow = now < deadline
if slow then interval=interval+tonumber(ARGV[3]) end
redis.call('hset',KEYS[1],'interval',interval,'next',now+interval*1000)
if slow then return 0 end
return 1
`;
const ISSUE = `
local ttl=math.min(redis.call('pttl',KEYS[1]),tonumber(ARGV[4]))
if ttl <= 0 or redis.call('get',KEYS[1]) ~= ARGV[1] then return 0 end
if not redis.call('set',KEYS[2],ARGV[3],'PX',ttl,'NX') then return 0 end
redis.call('set',KEYS[1],ARGV[2],'KEEPTTL')
return 1
`;
const Bootstrap = z.strictObject({
  version: z.literal(1),
  codeHash: DeviceFingerprint,
  issuedHash: DeviceFingerprint,
  deviceId: z.uuid(),
  challenge: DeviceEnrollmentChallenge,
});
const readBootstrap = (raw: string | null) => {
  if (!raw || raw.length > 4096) throw invalidDeviceGrant();
  try {
    return Bootstrap.parse(JSON.parse(raw));
  } catch {
    throw invalidDeviceGrant();
  }
};

export interface PairingTransition {
  apply(tx: Tx): Promise<void>;
  undo(): Promise<void>;
}

/** A versioned extension of the pairing store. No plaintext code or token is a Redis key or value. */
export class DeviceGrants {
  constructor(
    private readonly core: Core,
    private readonly perms: PermissionService,
    private readonly userKey: (hash: string) => string,
    private readonly nextCode: () => string,
    private readonly checkOffline: OfflineCheck,
  ) {}

  private get redis() {
    if (!this.core.bus.pub.isReady) throw unavailable();
    return this.core.bus.pub;
  }

  async start(
    req: FastifyRequest,
    request: DeviceGrantStartRequest,
    typedCode?: string,
  ): Promise<DeviceGrantStartResponse> {
    if (!deviceKeyFingerprint(request.public_key)) throw invalid();
    if (typedCode !== undefined && request.intent !== "new") throw invalid();
    const typedOwner = typedCode === undefined ? undefined : await claimTypedCode(this.core, typedCode);
    const web = this.core.env.OCW_PUBLIC_WEB_URL.replace(/\/+$/u, "");
    const createdAt = Date.now();
    const deviceCode = randomToken(32);
    const codeHash = sha256Hex(deviceCode);
    for (let attempt = 0; attempt < 5; attempt++) {
      const userCode = this.nextCode();
      const userCodeHash = sha256Hex(normalizeUserCode(userCode)!);
      const record: RecordV1 = {
        version: 1,
        request,
        typedOwner,
        codeHash,
        userCodeHash,
        createdAt,
        requestIp: req.ip,
        expiresAt: createdAt + PAIRING_TTL_SECONDS * 1000,
        status: "pending",
      };
      const won = await this.redis.eval(CREATE, {
        keys: [this.userKey(userCodeHash), pendingKey(codeHash), pollKey(codeHash)],
        arguments: [
          `v1:${codeHash}`,
          JSON.stringify(record),
          String(PAIRING_TTL_SECONDS),
          String(PAIRING_INTERVAL_SECONDS),
          String(createdAt + PAIRING_INTERVAL_SECONDS * 1000),
        ],
      });
      if (won === 1)
        return {
          device_code: deviceCode,
          user_code: userCode,
          expires_in: PAIRING_TTL_SECONDS,
          interval: PAIRING_INTERVAL_SECONDS,
          verification_uri: `${web}/settings/devices?add=server`,
          verification_uri_complete: `${web}/settings/devices?pair=${userCode}`,
        };
    }
    throw unavailable();
  }

  private async current(codeHash: string): Promise<Stored | null> {
    const key = pendingKey(codeHash);
    const raw = await this.redis.get(key);
    if (!raw || raw.length > 8192) return null;
    try {
      const record = RecordV1.parse(JSON.parse(raw));
      if (
        record.codeHash !== codeHash ||
        record.expiresAt <= Date.now() ||
        record.expiresAt !== record.createdAt + PAIRING_TTL_SECONDS * 1000
      )
        return null;
      return { key, raw, record };
    } catch {
      return null;
    }
  }

  private async swap(from: Stored, to: RecordV1) {
    return (
      (await this.redis.eval(CHANGE, { keys: [from.key], arguments: [from.raw, JSON.stringify(to)] })) === 1
    );
  }

  async byUser(req: FastifyRequest, canonical: string, lookup = false) {
    const hash = sha256Hex(canonical);
    const pointer = await this.redis.get(this.userKey(hash));
    if (!pointer?.startsWith("v1:")) return null;
    if (!secure(req, this.core)) throw invalid();
    await privatePerson(this.core, req);
    const stored = await this.current(pointer.slice(3));
    if (!stored || stored.record.userCodeHash !== hash) throw missing();
    const { review, status, typedOwner } = stored.record;
    const auth = authOf(req);
    if (
      typedOwner &&
      (typedOwner.userId !== auth.userId || typedOwner.organizationId !== auth.organizationId)
    )
      throw missing();
    if (review && (auth.userId !== review.ownerUserId || auth.organizationId !== review.organizationId))
      throw missing();
    if (status !== "pending") throw lookup ? missing() : decided();
    return stored;
  }

  /** ADR-0185: the review of the desktop app's own new computer, or null for any other request. */
  async reviewOwn(req: FastifyRequest, canonical: string, fingerprint: string) {
    const stored = await this.byUser(req, canonical, true);
    const request = stored?.record.request;
    if (
      !stored ||
      request?.client_id !== "ocw-desktop" ||
      request.intent !== "new" ||
      deviceKeyFingerprint(request.public_key) !== fingerprint
    )
      return null;
    return (await this.view(req, canonical, stored)).review ?? null;
  }

  /** Derive every field from trusted state. Reconstruct this exact review again inside approval. */
  private async inspect(tx: Tx, req: FastifyRequest, record: RecordV1): Promise<DeviceGrantReview> {
    const { organizationId, userId: ownerUserId } = authOf(req);
    await this.perms.assertCan(req, tx, "device.pair");
    const { request, review, typedOwner } = record;
    if (
      typedOwner &&
      (typedOwner.userId !== ownerUserId ||
        typedOwner.organizationId !== organizationId ||
        request.intent !== "new")
    )
      throw missing();
    const fingerprint = deviceKeyFingerprint(request.public_key);
    if (!fingerprint || record.expiresAt <= Date.now()) throw missing();
    const base = {
      reviewId: review?.reviewId ?? randomUUID(),
      organizationId,
      ownerUserId,
      clientId: request.client_id,
      fingerprint,
      machine: {
        name: request.name,
        platform: request.platform,
        runtimeVersion: request.runtime_version ?? null,
      },
    };
    if (request.intent === "new") return { ...base, intent: "new" };
    const [target] = await tx
      .select({
        state: devices.identityState,
        generation: devices.keyGeneration,
        fingerprint: devices.keyFingerprint,
        name: devices.name,
      })
      .from(devices)
      .where(
        and(
          eq(devices.id, request.device_id),
          eq(devices.organizationId, organizationId),
          eq(devices.ownerUserId, ownerUserId),
          isNull(devices.revokedAt),
        ),
      )
      .for("share");
    if (!target) throw missing();
    const details = { ...base, deviceId: request.device_id, targetName: target.name };
    if (request.intent === "upgrade") {
      if (target.state !== "unbound" || target.generation !== 0 || target.fingerprint !== null)
        throw missing();
      return { ...details, intent: "upgrade", generation: 0, nextGeneration: 1 };
    }
    if (
      target.state !== "bound" ||
      !target.fingerprint ||
      target.fingerprint === fingerprint ||
      target.generation >= 2_147_483_647
    )
      throw missing();
    return {
      ...details,
      intent: "replace_lost_key",
      generation: target.generation,
      nextGeneration: target.generation + 1,
      oldFingerprint: target.fingerprint,
    };
  }

  async view(req: FastifyRequest, canonical: string, stored: Stored): Promise<PairingRequestView> {
    const { record } = stored;
    const review = await this.core.db.withTenant(tenant(req), (tx) => this.inspect(tx, req, record));
    if (
      record.review
        ? !isDeepStrictEqual(record.review, review)
        : !(await this.swap(stored, { ...record, review }))
    )
      throw missing();
    return {
      userCode: formatUserCode(canonical),
      ...review.machine,
      requestIp: record.requestIp,
      requestedAt: new Date(record.createdAt).toISOString(),
      expiresAt: new Date(record.expiresAt).toISOString(),
      review,
    };
  }

  decision(
    req: FastifyRequest,
    stored: Stored,
    review: DeviceGrantReview | undefined,
    name?: string,
  ): PairingTransition {
    const { record } = stored;
    if (!review || !isDeepStrictEqual(record.review, review)) throw invalid();
    const approved = name !== undefined;
    const next: RecordV1 = approved
      ? { ...record, status: "approved", approvedName: name }
      : { ...record, status: "denied" };
    return {
      apply: async (tx) => {
        if (!isDeepStrictEqual(await this.inspect(tx, req, record), review)) throw missing();
        const { organizationId, ownerUserId: userId, reviewId: approvalId, intent } = review;
        if (approved) {
          const inserted = await tx
            .insert(deviceEnrollments)
            .values({
              codeHash: codeHashOf(approvalId),
              organizationId,
              userId,
              approvalId,
              intent,
              expiresAt: new Date(record.expiresAt).toISOString(),
              clientId: review.clientId,
              candidateFingerprint: review.fingerprint,
              targetDeviceId: intent === "new" ? null : review.deviceId,
              expectedGeneration: intent === "new" ? null : review.generation,
              currentFingerprint: intent === "replace_lost_key" ? review.oldFingerprint : null,
            })
            .onConflictDoNothing()
            .returning({ id: deviceEnrollments.approvalId });
          if (!inserted.length) throw decided();
        }
        await this.core.audit.record(tx, {
          action: approved ? "device.pairing_approved" : "device.pairing_denied",
          resourceType: "device_pairing",
          resourceId: approvalId,
          ...(intent === "new" ? {} : { deviceId: review.deviceId }),
          metadata: { intent },
        });
        if (record.expiresAt <= Date.now() || !(await this.swap(stored, next))) throw decided();
      },
      undo: async () => {
        await this.swap({ ...stored, raw: JSON.stringify(next) }, record);
      },
    };
  }

  async poll(input: DeviceGrantTokenRequest): Promise<DeviceGrantError | DeviceGrantTokenResponse> {
    const stored = await this.current(sha256Hex(input.device_code));
    if (!stored) return { error: "expired_token" };
    const { record } = stored;
    if (record.request.client_id !== input.client_id || record.status === "issued")
      return { error: "invalid_grant" };
    const pace = await this.redis.eval(POLL_INTERVAL, {
      keys: [pollKey(record.codeHash)],
      arguments: [
        String(Date.now()),
        String(PAIRING_INTERVAL_SECONDS),
        String(PAIRING_SLOW_DOWN_STEP_SECONDS),
      ],
    });
    if (pace === 0) return { error: "slow_down" };
    if (pace !== 1) return { error: "expired_token" };
    if (record.status === "denied") return { error: "access_denied" };
    if (record.status === "pending") return { error: "authorization_pending" };
    const { review, request, approvedName } = record;
    if (!review || !approvedName || !this.matchesRequest(review, request)) return { error: "invalid_grant" };

    // Redis may briefly have the decision before PostgreSQL commits. Never issue a
    // grant against a speculative decision or one whose transaction rolled back.
    const row = await this.core.db.lookups.deviceEnrollmentByCodeHash(codeHashOf(review.reviewId));
    if (!row) return { error: "authorization_pending" };
    const now = Date.now();
    if (row.consumedAt || row.organizationId !== review.organizationId || row.userId !== review.ownerUserId)
      return { error: "invalid_grant" };
    const expiresAt = Math.min(
      now + DEVICE_GRANT_SECONDS * 1000,
      record.expiresAt,
      Date.parse(row.expiresAt),
    );
    const life = Math.floor((expiresAt - now) / 1000);
    if (!(life > 0)) return { error: "expired_token" };

    const approvalId = review.reviewId;
    const deviceId = review.intent === "new" ? randomUUID() : review.deviceId;
    const challenge: DeviceEnrollmentChallenge = {
      version: 1,
      algorithm: "Ed25519",
      audience: DEVICE_PROOF_AUDIENCE,
      origin: new URL(this.core.env.OCW_PUBLIC_API_URL).origin,
      ownerUserId: row.userId,
      organizationId: row.organizationId,
      clientId: review.clientId,
      fingerprint: review.fingerprint,
      approvalId,
      nonce: randomToken(32),
      challengeId: randomUUID(),
      expiresAt,
      ...(review.intent === "new"
        ? { purpose: "new" as const, enrollmentId: approvalId, generation: 1 as const }
        : review.intent === "upgrade"
          ? { purpose: "upgrade" as const, deviceId, generation: 1 as const }
          : {
              purpose: "replace_lost_key" as const,
              deviceId,
              generation: review.generation,
              nextGeneration: review.nextGeneration,
              oldFingerprint: review.oldFingerprint,
            }),
    };
    const accessToken = `ocwb_${randomToken(32)}`;
    const issued = JSON.stringify({ ...record, status: "issued" });
    const grant = Bootstrap.parse({
      version: 1,
      codeHash: record.codeHash,
      issuedHash: sha256Hex(issued),
      deviceId,
      challenge,
    });
    const won = await this.redis.eval(ISSUE, {
      keys: [stored.key, grantKey(accessToken)],
      arguments: [stored.raw, issued, JSON.stringify(grant), String(expiresAt - now)],
    });
    if (won !== 1) return { error: "invalid_grant" };
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: life,
      device_id: deviceId,
      challenge,
    };
  }

  private matchesRequest(review: DeviceGrantReview, request: DeviceGrantStartRequest) {
    return (
      review.clientId === request.client_id &&
      review.fingerprint === deviceKeyFingerprint(request.public_key) &&
      review.intent === request.intent &&
      (review.intent === "new" || (request.intent !== "new" && review.deviceId === request.device_id)) &&
      review.machine.name === request.name &&
      review.machine.platform === request.platform &&
      review.machine.runtimeVersion === (request.runtime_version ?? null)
    );
  }

  async complete(req: FastifyRequest, body: DeviceGrantCompletion) {
    const token = DeviceBootstrapToken.safeParse(bearerValue(req.headers));
    if (!token.success) throw invalidDeviceGrant();
    // Burn before verification. No retry of this challenge, including after a failed write.
    const grant = readBootstrap(await this.redis.getDel(grantKey(token.data)));
    const { challenge, deviceId } = grant;
    if (body.challengeId !== challenge.challengeId || challenge.expiresAt <= Date.now())
      throw invalidDeviceGrant();
    const stored = await this.current(grant.codeHash);
    if (stored?.record.status !== "issued" || sha256Hex(stored.raw) !== grant.issuedHash)
      throw invalidDeviceGrant();
    const { request, review, approvedName } = stored.record;
    if (
      !review ||
      !approvedName ||
      !this.matchesRequest(review, request) ||
      review.reviewId !== challenge.approvalId ||
      review.intent !== challenge.purpose ||
      (review.intent !== "new" && review.deviceId !== deviceId)
    )
      throw invalidDeviceGrant();
    const proof = verifyEnrollmentProof(challenge, request.public_key, body.proof);
    if (!proof) throw invalidDeviceGrant();
    return enrollWithCodeHash(this.core, codeHashOf(review.reviewId), {
      via: "signed",
      ...(stored.record.typedOwner ? { fromTypedCode: true } : {}),
      name: approvedName,
      onSuperseded: (old) => retireDeviceGeneration(this.core, old),
      checkOffline: this.checkOffline,
      platform: review.machine.platform,
      proof,
      ...(review.intent === "new" ? { newDeviceId: deviceId } : {}),
    });
  }

  private async signedDevice(req: FastifyRequest) {
    const token = bearerValue(req.headers);
    const device = looksLikeJwt(token)
      ? await authenticateDeviceJwt(this.core, this.perms, req, token, "http")
      : null;
    if (device?.transport !== "http" || !device.keyId) throw unauthorized();
    return device;
  }

  async rotationChallenge(req: FastifyRequest, { publicKey }: z.infer<typeof RotationStart>) {
    const d = await this.signedDevice(req);
    const fingerprint = deviceKeyFingerprint(publicKey);
    if (!fingerprint || fingerprint === d.keyId) throw invalidDeviceGrant();
    const { organizationId, ownerUserId, deviceId, generation } = d;
    const { clientId, oldFingerprint } = await this.core.db.withTenant(
      { organizationId, userId: null },
      (tx) => rotationAuthority(tx, d, "share"),
    );
    const expiresAt = Math.min(d.expiresAt, Date.now() + DEVICE_GRANT_SECONDS * 1000);
    if (expiresAt <= Date.now()) throw invalidDeviceGrant();
    const challenge = DeviceRotationChallenge.parse({
      version: 1,
      algorithm: "Ed25519",
      purpose: "rotation",
      origin: new URL(this.core.env.OCW_PUBLIC_API_URL).origin,
      audience: DEVICE_PROOF_AUDIENCE,
      organizationId,
      ownerUserId,
      deviceId,
      generation,
      nextGeneration: generation + 1,
      oldFingerprint,
      fingerprint,
      clientId,
      challengeId: randomUUID(),
      nonce: randomToken(32),
      expiresAt,
    });
    const reserved = await this.redis.set(
      rotationKey(d, challenge.challengeId),
      JSON.stringify({ challenge, publicKey }),
      {
        condition: "NX",
        expiration: { type: "EX", value: DEVICE_GRANT_SECONDS },
      },
    );
    if (reserved !== "OK") throw unavailable();
    return challenge;
  }

  async rotate(req: FastifyRequest, { challengeId, proof }: z.infer<typeof RotationEnd>) {
    const d = await this.signedDevice(req);
    // Scope consumption to this generation so another device cannot burn a live request.
    const raw = await this.redis.getDel(rotationKey(d, challengeId));
    if (!raw || raw.length > 4096) throw invalidDeviceGrant();
    let record: z.infer<typeof RotationRecord>;
    try {
      record = RotationRecord.parse(JSON.parse(raw));
    } catch {
      throw invalidDeviceGrant();
    }
    const { challenge, publicKey } = record;
    const now = Date.now();
    if (
      challenge.challengeId !== challengeId ||
      challenge.expiresAt <= now ||
      challenge.expiresAt > now + DEVICE_GRANT_SECONDS * 1000
    )
      throw invalidDeviceGrant();
    return rotateDeviceIdentity(this.core, d, challenge, publicKey, proof, this.checkOffline);
  }

  /** ADR-0110: the presented v0.6.8 token of a live, unbound device in transition mode. */
  private async legacyDevice(req: FastifyRequest) {
    const token = bearerValue(req.headers);
    if (!this.core.env.OCW_ACCEPT_LEGACY_DEVICE_TOKEN || !token || looksLikeJwt(token)) throw unauthorized();
    const tokenHash = sha256Hex(token);
    const found = await this.core.db.lookups.legacyDeviceByTokenHash(tokenHash);
    if (!found) throw unauthorized();
    const { deviceId, organizationId } = found;
    const device = await this.core.db.withTenant({ organizationId, userId: null }, async (tx) => {
      const current = await lockLegacyDevice(tx, this.perms, deviceId);
      if (!current || current.tokenHash !== tokenHash) throw unauthorized();
      const [details] = await tx
        .select({ name: devices.name, platform: devices.platform })
        .from(devices)
        .where(and(eq(devices.id, deviceId), eq(devices.organizationId, organizationId)));
      const platform = DevicePlatform.safeParse(details?.platform);
      if (!details || !platform.success) throw unauthorized();
      return { name: details.name, platform: platform.data, ownerUserId: current.ownerUserId };
    });
    markDecided(req);
    req.device = { deviceId, organizationId, ownerUserId: device.ownerUserId };
    return { ...device, deviceId, organizationId, tokenHash };
  }

  /** Whoever holds the token can already act as this device, so binding a key with it adds no
   * exposure (ADR-0110). Record a one-use approval for exactly this key before any proof. */
  async legacyUpgradeChallenge(req: FastifyRequest, { publicKey }: DeviceLegacyUpgradeStart) {
    const fingerprint = deviceKeyFingerprint(publicKey);
    if (!fingerprint) throw invalidDeviceGrant();
    const { deviceId, organizationId, ownerUserId, tokenHash } = await this.legacyDevice(req);
    const approvalId = randomUUID();
    const expiresAt = Date.now() + DEVICE_GRANT_SECONDS * 1000;
    await this.core.db.withTenant({ organizationId, userId: ownerUserId }, async (tx) => {
      await tx.insert(deviceEnrollments).values({
        codeHash: codeHashOf(approvalId),
        organizationId,
        userId: ownerUserId,
        approvalId,
        intent: "upgrade",
        expiresAt: new Date(expiresAt).toISOString(),
        clientId: "ocw-runtime",
        candidateFingerprint: fingerprint,
        targetDeviceId: deviceId,
        expectedGeneration: 0,
        currentFingerprint: null,
      });
    });
    const challenge = DeviceEnrollmentChallenge.parse({
      version: 1,
      algorithm: "Ed25519",
      audience: DEVICE_PROOF_AUDIENCE,
      origin: new URL(this.core.env.OCW_PUBLIC_API_URL).origin,
      ownerUserId,
      organizationId,
      clientId: "ocw-runtime",
      fingerprint,
      approvalId,
      nonce: randomToken(32),
      challengeId: randomUUID(),
      expiresAt,
      purpose: "upgrade",
      deviceId,
      generation: 1,
    });
    const reserved = await this.redis.set(
      legacyUpgradeKey(tokenHash, challenge.challengeId),
      JSON.stringify({ challenge, publicKey }),
      { condition: "NX", expiration: { type: "EX", value: DEVICE_GRANT_SECONDS } },
    );
    if (reserved !== "OK") throw unavailable();
    return challenge;
  }

  /** Bind only the key that signed this device's own challenge, while its token is still current. */
  async legacyUpgrade(req: FastifyRequest, { challengeId, proof }: DeviceGrantCompletion) {
    const { name, platform, tokenHash, deviceId } = await this.legacyDevice(req);
    // Burn before verification, like every other one-use device challenge.
    const raw = await this.redis.getDel(legacyUpgradeKey(tokenHash, challengeId));
    if (!raw || raw.length > 4096) throw invalidDeviceGrant();
    let record: z.infer<typeof LegacyUpgradeRecord>;
    try {
      record = LegacyUpgradeRecord.parse(JSON.parse(raw));
    } catch {
      throw invalidDeviceGrant();
    }
    const { challenge, publicKey } = record;
    if (
      challenge.challengeId !== challengeId ||
      challenge.purpose !== "upgrade" ||
      challenge.deviceId !== deviceId ||
      challenge.expiresAt <= Date.now()
    )
      throw invalidDeviceGrant();
    const verified = verifyEnrollmentProof(challenge, publicKey, proof);
    if (!verified) throw invalidDeviceGrant();
    return enrollWithCodeHash(this.core, codeHashOf(challenge.approvalId), {
      via: "signed",
      name,
      platform,
      proof: verified,
      legacyTokenHash: tokenHash,
      onSuperseded: (old) => retireDeviceGeneration(this.core, old),
      checkOffline: this.checkOffline,
    });
  }

  /** The requester supplies only the context it saved before activation. Never consult
   * a device or disclose any missing field on this branch, even for an unknown approval. */
  async recoveryChallenge(input: DeviceGrantRecoveryRequest) {
    const challenge: DeviceRecoveryChallenge = {
      ...input,
      origin: new URL(this.core.env.OCW_PUBLIC_API_URL).origin,
      version: 1,
      algorithm: "Ed25519",
      audience: DEVICE_PROOF_AUDIENCE,
      purpose: "recovery",
      challengeId: randomUUID(),
      nonce: randomToken(32),
      expiresAt: Date.now() + DEVICE_GRANT_SECONDS * 1000,
    };
    const reserved = await this.redis.set(recoveryKey(challenge.challengeId), JSON.stringify(challenge), {
      condition: "NX",
      expiration: { type: "EX", value: DEVICE_GRANT_SECONDS },
    });
    if (reserved !== "OK") throw unavailable();
    return challenge;
  }

  async recover(body: DeviceGrantRecoveryCompletion) {
    const raw = await this.redis.getDel(recoveryKey(body.challengeId));
    if (!raw || raw.length > 4096) throw invalidDeviceGrant();
    let challenge: DeviceRecoveryChallenge;
    try {
      challenge = DeviceRecoveryChallenge.parse(JSON.parse(raw));
    } catch {
      throw invalidDeviceGrant();
    }
    if (challenge.challengeId !== body.challengeId) throw invalidDeviceGrant();
    const proof = verifyRecoveryProof(challenge, body.publicKey, body.proof);
    if (!proof) throw invalidDeviceGrant();
    // Only a proof authenticates the claim. Derive the tenant from the committed
    // approval and let the identity service recheck its exact current binding.
    const row = await this.core.db.lookups.deviceEnrollmentByCodeHash(codeHashOf(challenge.approvalId));
    if (!row || row.organizationId !== challenge.organizationId || row.userId !== challenge.ownerUserId)
      throw invalidDeviceGrant();
    return recoverDeviceIdentity(this.core, proof);
  }
}

/** No session, user JWT or legacy device credential substitutes for a scoped proof. */
export function registerDeviceGrantRoutes(
  app: App,
  core: Core,
  grants: DeviceGrants,
  startLimitKey: (ip: string) => string,
  admitStart: () => Promise<void>,
) {
  app.register(async (raw) => {
    const scope = raw as App;
    scope.addHook("onRequest", async (req, reply) => {
      noStore(reply);
      if (!secure(req, core) || req.url.includes("?")) throw invalid();
    });
    // Do not serialize validation details or log credentials, proof bytes or database parameters.
    scope.setErrorHandler((error, _req, reply) => {
      const code = (error as { statusCode?: number }).statusCode ?? 503;
      if (code === 401) return reply.status(401).send({ error: "invalid_grant" });
      const unavailable = code >= 500 || code === 429;
      return reply
        .status(code === 429 ? 429 : unavailable ? 503 : 400)
        .send({ error: unavailable ? "temporarily_unavailable" : "invalid_grant" });
    });
    const rotation = {
      authz: "device" as const,
      rateLimit: {
        max: 60,
        timeWindow: "1 minute",
        keyGenerator: (req: FastifyRequest) => `device-rotate:${startLimitKey(req.ip)}`,
      },
    };
    scope.post(
      "/devices/rotate/challenge",
      {
        config: rotation,
        bodyLimit: 2048,
        schema: { tags: ["device"], body: RotationStart, response: { 200: DeviceRotationChallenge } },
      },
      (req) => grants.rotationChallenge(req, req.body),
    );
    scope.post(
      "/devices/rotate",
      {
        config: rotation,
        bodyLimit: 2048,
        schema: { tags: ["device"], body: RotationEnd, response: { 200: DeviceGrantBinding } },
      },
      (req) => grants.rotate(req, req.body),
    );
    const legacyUpgrade = {
      authz: "device" as const,
      rateLimit: {
        max: 10,
        timeWindow: "10 minutes",
        keyGenerator: (req: FastifyRequest) => `device-legacy-upgrade:${startLimitKey(req.ip)}`,
      },
    };
    scope.post(
      "/devices/legacy-upgrade/challenge",
      {
        config: legacyUpgrade,
        bodyLimit: 2048,
        schema: {
          tags: ["device"],
          body: DeviceLegacyUpgradeStart,
          response: { 200: DeviceEnrollmentChallenge },
        },
      },
      (req) => grants.legacyUpgradeChallenge(req, req.body),
    );
    scope.post(
      "/devices/legacy-upgrade",
      {
        config: legacyUpgrade,
        bodyLimit: 2048,
        schema: { tags: ["device"], body: DeviceGrantCompletion, response: { 200: DeviceGrantBinding } },
      },
      (req) => grants.legacyUpgrade(req, req.body),
    );
    const config = { authz: "public" as const, rateLimit: { max: 60, timeWindow: "1 minute" } };
    scope.post(
      "/devices/pairings/complete",
      {
        config,
        bodyLimit: 2048,
        schema: { tags: ["device"], body: DeviceGrantCompletion, response: { 200: DeviceGrantBinding } },
      },
      (req) => grants.complete(req, req.body),
    );
    scope.post(
      "/devices/pairings/recover/challenge",
      {
        config: {
          authz: "public",
          rateLimit: {
            max: 10,
            timeWindow: "10 minutes",
            keyGenerator: (req: FastifyRequest) => `pair-recover:${startLimitKey(req.ip)}`,
          },
        },
        bodyLimit: 2048,
        schema: {
          tags: ["device"],
          body: DeviceGrantRecoveryRequest,
          response: { 200: DeviceRecoveryChallenge },
        },
      },
      async (req) => {
        await admitStart();
        return grants.recoveryChallenge(req.body);
      },
    );
    scope.post(
      "/devices/pairings/recover",
      {
        config,
        bodyLimit: 2048,
        schema: {
          tags: ["device"],
          body: DeviceGrantRecoveryCompletion,
          response: { 200: DeviceGrantBinding, 409: DeviceGrantApprovalExpired },
        },
      },
      async (req, reply) => {
        const outcome = await grants.recover(req.body);
        return "error" in outcome ? reply.status(409).send(outcome) : outcome;
      },
    );
  });
}
