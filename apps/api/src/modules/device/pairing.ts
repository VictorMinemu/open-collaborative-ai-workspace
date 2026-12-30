import { randomInt } from "node:crypto";
import { isIP } from "node:net";
import {
  ApprovePairingRequest,
  DenyPairingRequest,
  DeviceGrantStartRequest,
  DeviceGrantStartResponse,
  DevicePlatform,
  EnrollDeviceRequest,
  EnrollDeviceResponse,
  formatUserCode,
  INSTALLED_WORKSPACE_ORIGIN,
  LegacyDeviceEnrollment,
  LegacyPairingPoll,
  normalizeUserCode,
  Ok,
  OwnPairingRequest,
  PAIRING_INTERVAL_SECONDS,
  PAIRING_TTL_SECONDS,
  type PairingErrorCode,
  PairingLookupRequest,
  PairingRequestView,
  PairingTokenRequest,
  PairingTokenResponse,
  StartPairingRequest,
  StartPairingResponse,
  USER_CODE_ALPHABET,
  USER_CODE_LENGTH,
} from "@ocw/contracts";
import { deviceEnrollments, type Tx } from "@ocw/db";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { type App, authOf, type Core, tenant } from "../../core";
import { randomToken, sha256Hex } from "../../lib/crypto";
import { badRequest, conflict, forbidden, HttpError, notFound } from "../../lib/errors";
import type { RedisClient } from "../../lib/redis";
import { AuthzDeniedError, type PermissionService } from "../organization";
import {
  DeviceGrants,
  isGrantForm,
  noStore,
  type PairingTransition,
  registerDeviceGrantRoutes,
  registerGrantForms,
  secure,
} from "./device-grant";
import { enrollLegacyDevice } from "./enroll";
import type { OfflineCheck } from "./session-reconciliation";

/**
 * Signed device authorization and temporary compatibility with older JSON clients.
 * The start and poll limits and the authenticated user decision routes are shared.
 * The two protocols have separate pending state, grant types and enrollment hashes.
 */

const KEY_PREFIX = "ocw:pair:";
const deviceCodeKey = (deviceCodeHash: string) => `${KEY_PREFIX}dc:${deviceCodeHash}`;
const userCodeKey = (userCodeHash: string) => `${KEY_PREFIX}uc:${userCodeHash}`;

/** Up to this many user-code collisions are retried before a start answers 503. */
const USER_CODE_ATTEMPTS = 5;

/**
 * Workspace-wide bound on starts (07.12 review LO-04): at most this many pairings start in one pairing lifetime (a
 * fixed 10-minute window counted in Redis), so rotating client addresses cannot fill the Redis that carries realtime.
 * Far above any real workspace's pairings; over it a start answers 503 `pairing_unavailable` until the window ends.
 */
export const PAIRING_STARTS_CAP = 1_000;
export const PAIRING_STARTS_KEY = `${KEY_PREFIX}starts`;

/**
 * The start route's rate-limit key (LO-04): an IPv4 address as it is (an IPv4-mapped IPv6 address as its IPv4), an
 * IPv6 address as its /64, since one host usually holds a whole /64 and could otherwise rotate through it. Anything
 * else is its own key.
 */
export function startLimitKey(ip: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1]!;
  if (isIP(ip) !== 6) return ip;
  const [head = "", tail = ""] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  // `::` stands for the zero groups between the two halves (an embedded IPv4 tail counts as two groups).
  const rightGroups = right.reduce((n, g) => n + (g.includes(".") ? 2 : 1), 0);
  const groups = ip.includes("::")
    ? [...left, ...Array<string>(8 - left.length - rightGroups).fill("0"), ...right]
    : left;
  return `${groups
    .slice(0, 4)
    .map((g) => Number.parseInt(g, 16).toString(16))
    .join(":")}::/64`;
}

/** A fresh user code: 8 uniform draws over the 32-symbol Crockford alphabet (40 bits), shown `XXXX-XXXX`. */
export function generateUserCode(): string {
  let raw = "";
  for (let i = 0; i < USER_CODE_LENGTH; i++) raw += USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)];
  return formatUserCode(raw);
}

/**
 * The `device_enrollments.code_hash` of a device-code pairing: domain-separated from the typed-code hash
 * (`sha256(normalized code)`), so a device code can never be redeemed as a typed code or the other way round.
 */
export function pairingEnrollmentHash(deviceCode: string): string {
  return sha256Hex(`pair:${deviceCode}`);
}

const Iso = z.string();
/** What Redis holds for one pending request under `ocw:pair:dc:<sha256(deviceCode)>` (PD-06). No code in clear. */
export const PairingRecord = z.object({
  userCodeHash: z.string(),
  enrollmentHash: z.string(),
  name: z.string(),
  platform: DevicePlatform,
  runtimeVersion: z.string().nullable(),
  requestIp: z.string().nullable(),
  createdAt: Iso,
  expiresAt: Iso,
  status: z.enum(["pending", "approved", "denied"]),
  lastPollAt: Iso.nullable(),
  approvedName: z.string().nullable().optional(),
  decidedBy: z.string().nullable().optional(),
});
export type PairingRecord = z.infer<typeof PairingRecord>;
type PairingStatus = PairingRecord["status"];

/**
 * Compare-and-set of the status (KEYS[1] the record, ARGV[1] the expected status, ARGV[2] the new one, ARGV[3] a JSON
 * object of fields to merge). Keeps the TTL. 1 when it won, 0 when the record is gone or no longer in ARGV[1].
 */
const DECIDE = `
local v = redis.call('get', KEYS[1])
if not v then return 0 end
local r = cjson.decode(v)
if r.status ~= ARGV[1] then return 0 end
r.status = ARGV[2]
for k, val in pairs(cjson.decode(ARGV[3])) do r[k] = val end
redis.call('set', KEYS[1], cjson.encode(r), 'KEEPTTL')
return 1
`;

/** One start in the window (KEYS[1] the counter, ARGV[1] the window in seconds): the new count. */
const ADMIT_START = `
local n = redis.call('incr', KEYS[1])
if redis.call('ttl', KEYS[1]) < 0 then redis.call('expire', KEYS[1], ARGV[1]) end
return n
`;

/**
 * The reverse of one decision (KEYS[1] the record, ARGV[1] the decided status, ARGV[2] the deciding user): back to
 * pending, only while the record still holds that decision by that user. Keeps the TTL. 1 when it was undone.
 */
const UNDECIDE = `
local v = redis.call('get', KEYS[1])
if not v then return 0 end
local r = cjson.decode(v)
if r.status ~= ARGV[1] or r.decidedBy ~= ARGV[2] then return 0 end
r.status = 'pending'
r.approvedName = cjson.null
r.decidedBy = cjson.null
redis.call('set', KEYS[1], cjson.encode(r), 'KEEPTTL')
return 1
`;

/**
 * One poll (KEYS[1] the record, ARGV[1] now): answers the record as it was before this poll and, when it is pending,
 * stamps `lastPollAt`, atomically so a poll can never overwrite a decision made between its read and its write.
 */
const POLL = `
local v = redis.call('get', KEYS[1])
if not v then return false end
local r = cjson.decode(v)
if r.status == 'pending' then
  r.lastPollAt = ARGV[1]
  redis.call('set', KEYS[1], cjson.encode(r), 'KEEPTTL')
end
return v
`;

const parseRecord = (raw: unknown): PairingRecord | null => {
  if (typeof raw !== "string") return null;
  try {
    const parsed = PairingRecord.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

/** The pending pairings in Redis (PD-06). Lost Redis state reads as "expired, start again". */
export class PairingStore {
  constructor(private readonly redis: RedisClient) {}

  /**
   * Store a new request under a fresh user code (its key set NX, so two live requests never share a code; up to five
   * draws) and return that user code. 503 `pairing_unavailable` when every draw collided.
   */
  async create(
    deviceCodeHash: string,
    record: Omit<PairingRecord, "userCodeHash" | "status" | "lastPollAt">,
  ): Promise<string> {
    for (let attempt = 0; attempt < USER_CODE_ATTEMPTS; attempt++) {
      const userCode = generateUserCode();
      const userCodeHash = sha256Hex(normalizeUserCode(userCode)!);
      const claimed = await this.redis.set(userCodeKey(userCodeHash), deviceCodeHash, {
        condition: "NX",
        expiration: { type: "EX", value: PAIRING_TTL_SECONDS },
      });
      if (claimed !== "OK") continue;
      const full: PairingRecord = { ...record, userCodeHash, status: "pending", lastPollAt: null };
      await this.redis.set(deviceCodeKey(deviceCodeHash), JSON.stringify(full), {
        expiration: { type: "EX", value: PAIRING_TTL_SECONDS },
      });
      return userCode;
    }
    throw new HttpError(503, "pairing_unavailable", "Pairing is busy right now; try again in a moment");
  }

  async byDeviceCodeHash(deviceCodeHash: string): Promise<PairingRecord | null> {
    return parseRecord(await this.redis.get(deviceCodeKey(deviceCodeHash)));
  }

  /** The request behind a canonical user code, with the device-code hash that keys it. */
  async byUserCode(canonical: string): Promise<{ deviceCodeHash: string; record: PairingRecord } | null> {
    const deviceCodeHash = await this.redis.get(userCodeKey(sha256Hex(canonical)));
    if (typeof deviceCodeHash !== "string" || !/^[0-9a-f]{64}$/u.test(deviceCodeHash)) return null;
    const record = await this.byDeviceCodeHash(deviceCodeHash);
    return record ? { deviceCodeHash, record } : null;
  }

  /** Counts one start in the current window; 503 `pairing_unavailable` above `PAIRING_STARTS_CAP` (LO-04). */
  async admitStart(): Promise<void> {
    if (!this.redis.isReady)
      throw new HttpError(503, "pairing_unavailable", "Pairing is temporarily unavailable");
    const n = await this.redis.eval(ADMIT_START, {
      keys: [PAIRING_STARTS_KEY],
      arguments: [String(PAIRING_TTL_SECONDS)],
    });
    if (typeof n === "number" && n > PAIRING_STARTS_CAP) {
      throw new HttpError(
        503,
        "pairing_unavailable",
        "Pairing is busy right now; try again in a few minutes",
      );
    }
  }

  /** Atomic status change `from` → `to` with merged fields; false when another decision (or expiry) came first. */
  async decide(
    deviceCodeHash: string,
    from: PairingStatus,
    to: PairingStatus,
    fields: Partial<Pick<PairingRecord, "approvedName" | "decidedBy">> = {},
  ): Promise<boolean> {
    const won = await this.redis.eval(DECIDE, {
      keys: [deviceCodeKey(deviceCodeHash)],
      arguments: [from, to, JSON.stringify(fields)],
    });
    return won === 1;
  }

  /**
   * Undo `decide(…, "pending", status, { decidedBy })` when the transaction it ran in did not commit (07.12 review
   * LO-02): otherwise Redis would say approved with no enrollment row, and every retry would answer 409.
   */
  async undecide(deviceCodeHash: string, status: "approved" | "denied", decidedBy: string): Promise<boolean> {
    const undone = await this.redis.eval(UNDECIDE, {
      keys: [deviceCodeKey(deviceCodeHash)],
      arguments: [status, decidedBy],
    });
    return undone === 1;
  }

  /** The record before this poll (null when gone); a pending record gets `lastPollAt = now`. */
  async touchPoll(deviceCodeHash: string, now: Date): Promise<PairingRecord | null> {
    return parseRecord(
      await this.redis.eval(POLL, { keys: [deviceCodeKey(deviceCodeHash)], arguments: [now.toISOString()] }),
    );
  }

  /** Forget a request (both keys). */
  async remove(deviceCodeHash: string, userCodeHash: string): Promise<void> {
    await this.redis.del([deviceCodeKey(deviceCodeHash), userCodeKey(userCodeHash)]);
  }
}

/** RFC 8628 §3.5 answers as HTTP 400 in the API's error envelope. */
const PAIRING_ERRORS: Record<PairingErrorCode, string> = {
  authorization_pending: "Waiting for approval in Settings › Devices",
  slow_down: "Polling too fast",
  access_denied: "The pairing was denied",
  expired_token: "The code expired; start again",
};
const pairingError = (code: PairingErrorCode) => badRequest(PAIRING_ERRORS[code], code);

const notFoundCode = () => notFound("This code is not valid or has expired", "pairing_not_found");
const alreadyDecided = () => conflict("This pairing was already approved or denied", "already_decided");

const isUniqueViolation = (err: unknown): boolean => {
  const e = err as { code?: string; cause?: { code?: string } } | null;
  return e?.code === "23505" || e?.cause?.code === "23505";
};

/** The canonical user code of a validated body field (the schema already refused anything else). */
const canonicalOf = (userCode: string): string => {
  const canonical = normalizeUserCode(userCode);
  if (!canonical) throw notFoundCode();
  return canonical;
};

const webUrlOf = (core: Core) => core.env.OCW_PUBLIC_WEB_URL.replace(/\/+$/u, "");

/**
 * `POST /api/v1/devices/pairings` (start) and `/pairings/token` (poll), both public; `/pairings/lookup`, `/approve`
 * and `/deny` for a signed-in member holding `device.pair`, sharing one bucket of 10 per minute per member (PD-07),
 * so a member guessing codes cannot multiply it across the three routes. The limits are shared through Redis
 * and per apparent client IP (`OCW_TRUST_PROXY` behind a proxy).
 */
export function registerDevicePairingRoutes(
  app: App,
  core: Core,
  perms: PermissionService,
  checkOffline: OfflineCheck,
): void {
  const store = new PairingStore(core.bus.pub);
  const grants = new DeviceGrants(core, perms, userCodeKey, generateUserCode, checkOffline);
  registerDeviceGrantRoutes(app, core, grants, startLimitKey, () => store.admitStart());
  // A legacy JSON client receives explicit update instructions and cannot spend a code.
  const legacyEnrollment = EnrollDeviceRequest.pick({ name: true, platform: true }).extend({
    code: z.string().trim().min(4).max(32),
  });
  app.post(
    "/devices/enroll",
    {
      config: { authz: "public", rateLimit: { max: 20, timeWindow: "1 minute" } },
      bodyLimit: 4096,
      onRequest: async (req, reply) => {
        noStore(reply);
        if (!secure(req, core) || req.url.includes("?") || req.headers.authorization !== undefined)
          throw badRequest("Unsupported device authorization request");
      },
      schema: {
        tags: ["device"],
        body: z.union([EnrollDeviceRequest, legacyEnrollment]),
        response: { 200: EnrollDeviceResponse },
      },
    },
    async (req) => {
      if (!("public_key" in req.body))
        throw badRequest(
          "Update the runtime and start a new pairing in Settings › Devices.",
          "upgrade_required",
        );
      await store.admitStart();
      const { code, ...candidate } = req.body;
      return grants.start(req, candidate, code);
    },
  );
  const requireUser = core.identity.requireUser;
  const decisionLimit = app.rateLimit({
    max: 10,
    timeWindow: "1 minute",
    keyGenerator: (req: FastifyRequest) => `pair:${req.auth?.userId ?? req.ip}`,
  });
  const decider = {
    config: { authz: "user" as const },
    // requireUser first, so the shared bucket is the member, not the IP.
    preHandler: [requireUser, decisionLimit, perms.requirePermission("device.pair")],
  };

  /**
   * One decision: `write` records it in the approver's tenant transaction, then, last inside that transaction, the
   * Redis compare-and-set from pending runs (a lost race throws 409 and rolls `write` back). Redis cannot join the
   * transaction, so when the commit itself fails after the compare-and-set won, the decision is undone in Redis
   * (07.12 review LO-02): the request is pending again and the approver can retry, instead of an "approved" record
   * with no enrollment row that answers 409 to every retry until it expires.
   */
  async function decideInTransaction(req: FastifyRequest, transition: PairingTransition): Promise<void> {
    let won = false;
    try {
      await core.db.withTenant(tenant(req), async (tx) => {
        await transition.apply(tx);
        won = true;
      });
    } catch (err) {
      if (won) await transition.undo().catch(() => {});
      if (err instanceof HttpError || err instanceof AuthzDeniedError) throw err;
      // Database errors can carry approval details in query parameters.
      throw new Error("Device approval transaction failed");
    }
  }

  async function decideLegacy(
    req: FastifyRequest,
    deviceCodeHash: string,
    status: "approved" | "denied",
    write: (tx: Tx) => Promise<{ approvedName?: string }>,
  ): Promise<void> {
    const decidedBy = authOf(req).userId;
    await decideInTransaction(req, {
      apply: async (tx) => {
        const fields = await write(tx);
        if (!(await store.decide(deviceCodeHash, "pending", status, { ...fields, decidedBy })))
          throw alreadyDecided();
      },
      undo: async () => {
        await store.undecide(deviceCodeHash, status, decidedBy);
      },
    });
  }

  app.register(async (raw) => {
    const scope = raw as App;
    registerGrantForms(scope, core);

    scope.post(
      "/devices/pairings",
      {
        // No session yet: the server is anonymous until an owner approves it.
        // Per IPv4 address or IPv6 /64 (LO-04), plus the workspace-wide cap in the handler.
        config: {
          authz: "public",
          rateLimit: {
            max: 10,
            timeWindow: "10 minutes",
            keyGenerator: (req: FastifyRequest) => `pair-start:${startLimitKey(req.ip)}`,
          },
        },
        schema: {
          tags: ["device"],
          body: z.union([StartPairingRequest, DeviceGrantStartRequest]),
          response: { 200: z.union([StartPairingResponse, DeviceGrantStartResponse]) },
        },
      },
      async (req) => {
        if (isGrantForm(req) !== "client_id" in req.body)
          throw badRequest("Unsupported device authorization request");
        await store.admitStart();
        if ("client_id" in req.body) return grants.start(req, req.body);
        const { name, platform, runtimeVersion } = req.body;
        const deviceCode = randomToken(32);
        const now = new Date();
        const userCode = await store.create(sha256Hex(deviceCode), {
          enrollmentHash: pairingEnrollmentHash(deviceCode),
          name,
          platform,
          runtimeVersion: runtimeVersion ?? null,
          requestIp: req.ip ?? null,
          createdAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + PAIRING_TTL_SECONDS * 1000).toISOString(),
        });
        const web = webUrlOf(core);
        return {
          deviceCode,
          userCode,
          verificationUri: `${web}/settings/devices?add=server`,
          verificationUriComplete: `${web}/settings/devices?pair=${userCode}`,
          expiresIn: PAIRING_TTL_SECONDS,
          interval: PAIRING_INTERVAL_SECONDS,
        };
      },
    );

    scope.post(
      "/devices/pairings/token",
      {
        // Authenticated by the device code itself (the poll secret, in the body only).
        config: { authz: "public", rateLimit: { max: 60, timeWindow: "1 minute" } },
        schema: {
          tags: ["device"],
          body: z.union([LegacyPairingPoll, PairingTokenRequest]),
          response: { 200: z.union([PairingTokenResponse, LegacyDeviceEnrollment]) },
        },
      },
      async (req, reply) => {
        if (isGrantForm(req) !== "client_id" in req.body)
          throw badRequest("Unsupported device authorization request");
        if ("client_id" in req.body) {
          const result = await grants.poll(req.body);
          if ("error" in result) return (reply as FastifyReply).status(400).send(result);
          return result;
        }
        noStore(reply);
        const { deviceCode } = req.body;
        const deviceCodeHash = sha256Hex(deviceCode);
        const now = new Date();
        const record = await store.touchPoll(deviceCodeHash, now);
        if (!record) throw pairingError("expired_token");
        if (record.status === "denied") {
          await store.remove(deviceCodeHash, record.userCodeHash);
          throw pairingError("access_denied");
        }
        if (record.status === "pending") {
          const last = record.lastPollAt ? new Date(record.lastPollAt).getTime() : null;
          if (last !== null && now.getTime() - last < PAIRING_INTERVAL_SECONDS * 1000) {
            throw pairingError("slow_down");
          }
          throw pairingError("authorization_pending");
        }
        // A legacy approval has no reviewed public key. Leave a speculative decision in Redis
        // until its transaction commits or rolls back, then retire it without creating a device.
        if (!(await core.db.lookups.deviceEnrollmentByCodeHash(pairingEnrollmentHash(deviceCode))))
          throw pairingError("authorization_pending");
        if (core.env.OCW_ACCEPT_LEGACY_DEVICE_TOKEN) {
          // ADR-0104 transition mode: an unbound device with a token, as v0.6.8 did. Never a key binding.
          try {
            const enrolled = await enrollLegacyDevice(core, pairingEnrollmentHash(deviceCode), {
              name: record.approvedName ?? record.name,
              platform: record.platform,
            });
            await store.remove(deviceCodeHash, record.userCodeHash).catch(() => {});
            req.log.warn(
              { deviceId: enrolled.deviceId },
              "device paired without a key (OCW_ACCEPT_LEGACY_DEVICE_TOKEN); upgrade it in Settings › Devices",
            );
            return enrolled;
          } catch (err) {
            if (!(err instanceof HttpError) || !["code_used", "code_expired"].includes(err.code)) throw err;
          }
        }
        await store.remove(deviceCodeHash, record.userCodeHash);
        throw pairingError("expired_token");
      },
    );
  });

  app.post(
    "/devices/pairings/approve",
    { ...decider, schema: { tags: ["device"], body: ApprovePairingRequest, response: { 200: Ok } } },
    async (req) => {
      const canonical = canonicalOf(req.body.userCode);
      const { name, review } = req.body;
      const signed = await grants.byUser(req, canonical);
      if (signed) {
        await decideInTransaction(req, grants.decision(req, signed, review, name));
        return { ok: true as const };
      }
      if (review) throw notFoundCode();
      const found = await store.byUserCode(canonical);
      if (!found) throw notFoundCode();
      const { deviceCodeHash, record } = found;
      if (record.status !== "pending") throw alreadyDecided();
      const auth = authOf(req);
      await decideLegacy(req, deviceCodeHash, "approved", async (tx) => {
        try {
          await tx.insert(deviceEnrollments).values({
            codeHash: record.enrollmentHash,
            organizationId: auth.organizationId,
            userId: auth.userId,
            expiresAt: record.expiresAt,
          });
        } catch (err) {
          // A concurrent approval of the same request committed its row first.
          if (isUniqueViolation(err)) throw alreadyDecided();
          throw err;
        }
        await core.audit.record(tx, {
          action: "device.pairing_approved",
          resourceType: "device_pairing",
          metadata: {
            name,
            requestedName: record.name,
            platform: record.platform,
            requestIp: record.requestIp,
            runtimeVersion: record.runtimeVersion,
          },
        });
        // Last, still inside the transaction: a lost race rolls the enrollment row and the audit row back.
        return { approvedName: name };
      });
      return { ok: true as const };
    },
  );

  // ADR-0185: the installed app's own request, confirmed by the person in a native window. app.ts binds the viewer.
  app.post(
    "/devices/pairings/own",
    { ...decider, schema: { tags: ["device"], body: OwnPairingRequest, response: { 200: Ok } } },
    async (req) => {
      const { userCode, fingerprint, name } = req.body;
      if (req.headers.origin !== INSTALLED_WORKSPACE_ORIGIN) throw forbidden();
      const canonical = canonicalOf(userCode);
      const review = await grants.reviewOwn(req, canonical, fingerprint);
      const signed = await grants.byUser(req, canonical);
      if (!review || !signed) throw notFoundCode();
      await decideInTransaction(req, grants.decision(req, signed, review, name));
      return { ok: true as const };
    },
  );

  app.post(
    "/devices/pairings/deny",
    { ...decider, schema: { tags: ["device"], body: DenyPairingRequest, response: { 200: Ok } } },
    async (req) => {
      const canonical = canonicalOf(req.body.userCode);
      const signed = await grants.byUser(req, canonical);
      if (signed) {
        await decideInTransaction(req, grants.decision(req, signed, req.body.review));
        return { ok: true as const };
      }
      if (req.body.review) throw notFoundCode();
      const found = await store.byUserCode(canonical);
      if (!found) throw notFoundCode();
      const { deviceCodeHash, record } = found;
      if (record.status !== "pending") throw alreadyDecided();
      await decideLegacy(req, deviceCodeHash, "denied", async (tx) => {
        await core.audit.record(tx, {
          action: "device.pairing_denied",
          resourceType: "device_pairing",
          metadata: { requestedName: record.name, platform: record.platform, requestIp: record.requestIp },
        });
        // A lost race throws in the compare-and-set after this, so the audit row rolls back with it.
        return {};
      });
      return { ok: true as const };
    },
  );

  app.post(
    "/devices/pairings/lookup",
    {
      ...decider,
      schema: { tags: ["device"], body: PairingLookupRequest, response: { 200: PairingRequestView } },
    },
    async (req, reply) => {
      noStore(reply);
      const canonical = canonicalOf(req.body.userCode);
      const signed = await grants.byUser(req, canonical, true);
      if (signed) return grants.view(req, canonical, signed);
      const found = await store.byUserCode(canonical);
      // Only a pending request can be shown; a decided or vanished one reads like an unknown code.
      if (found?.record.status !== "pending") throw notFoundCode();
      const { record } = found;
      // The resolver decided `device.pair` in the preHandler; this read is pre-tenant (Redis) and names no org data.
      return {
        userCode: formatUserCode(canonical),
        name: record.name,
        platform: record.platform,
        runtimeVersion: record.runtimeVersion,
        requestIp: record.requestIp,
        requestedAt: record.createdAt,
        expiresAt: record.expiresAt,
      };
    },
  );
}
