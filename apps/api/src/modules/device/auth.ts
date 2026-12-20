import { randomUUID } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { deviceEnrollments, devices, orgMembers, type Tx, tenantOf } from "@ocw/db";
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { decodeJwt } from "jose";
import { markDecided } from "../../authz";
import type { Core } from "../../core";
import type { PermissionService } from "../organization";
import { deviceKeyFingerprint } from "./device-proof";
import type { DeviceRef, SendResult } from "./hub";

/** A compact JWS (three base64url segments). Raw device tokens (`ocwd_…`) never contain a dot. */
const COMPACT_JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** The `Authorization: Bearer <value>` credential, or "" when absent. */
export function bearerValue(headers: IncomingHttpHeaders): string {
  const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(headers.authorization ?? "");
  return m?.[1] ?? "";
}

export function looksLikeJwt(value: string): boolean {
  return COMPACT_JWT.test(value);
}

declare module "fastify" {
  interface FastifyRequest {
    device?: DeviceRef;
    /** Used only to check the detached proof, never passed to application handlers. */
    deviceSocketKey?: { publicKey: string; fingerprint: string; clientId: string };
  }
}

/** Lock the device before its owner, matching the binding transaction. This is used for
 * both issuance and authentication. No request cache may outlive a change of authority. */
export async function lockLiveDevice(
  tx: Tx,
  perms: PermissionService,
  deviceId: string,
  lock: "share" | "update" = "share",
) {
  const { organizationId } = tenantOf(tx);
  const [device] = await tx
    .select({
      deviceId: devices.id,
      ownerUserId: devices.ownerUserId,
      state: devices.identityState,
      generation: devices.keyGeneration,
      keyId: devices.keyFingerprint,
      publicKey: devices.publicKey,
      approvalId: devices.enrollmentRecoveryId,
      connectionId: devices.currentConnectionId,
    })
    .from(devices)
    .where(
      and(eq(devices.id, deviceId), eq(devices.organizationId, organizationId), isNull(devices.revokedAt)),
    )
    .for(lock);
  if (!device) return null;
  const [owner] = await tx
    .select({ id: orgMembers.id })
    .from(orgMembers)
    .where(
      and(
        eq(orgMembers.organizationId, organizationId),
        eq(orgMembers.userId, device.ownerUserId),
        isNull(orgMembers.deactivatedAt),
      ),
    )
    .for("share");
  if (!owner || !(await perms.decide(tx, { kind: "device", deviceId }, "device.link")).allowed) return null;
  if (
    device.state !== "bound" ||
    !device.keyId ||
    device.generation < 1 ||
    deviceKeyFingerprint(device.publicKey) !== device.keyId
  )
    return null;
  return { ...device, organizationId, keyId: device.keyId };
}

/** ADR-0104 transition mode only. Lock an unbound legacy device, owner first-class as above. Never a bound,
 * keyed, upgraded or revoked row, so a token can never stand in for a signed identity. */
export async function lockLegacyDevice(
  tx: Tx,
  perms: PermissionService,
  deviceId: string,
  lock: "share" | "update" = "share",
) {
  const { organizationId } = tenantOf(tx);
  const [device] = await tx
    .select({
      deviceId: devices.id,
      ownerUserId: devices.ownerUserId,
      state: devices.identityState,
      generation: devices.keyGeneration,
      keyId: devices.keyFingerprint,
      publicKey: devices.publicKey,
      tokenHash: devices.tokenHash,
    })
    .from(devices)
    .where(
      and(eq(devices.id, deviceId), eq(devices.organizationId, organizationId), isNull(devices.revokedAt)),
    )
    .for(lock);
  if (
    device?.state !== "unbound" ||
    device.generation !== 0 ||
    device.keyId !== null ||
    device.publicKey !== null ||
    !device.tokenHash
  )
    return null;
  const [owner] = await tx
    .select({ id: orgMembers.id })
    .from(orgMembers)
    .where(
      and(
        eq(orgMembers.organizationId, organizationId),
        eq(orgMembers.userId, device.ownerUserId),
        isNull(orgMembers.deactivatedAt),
      ),
    )
    .for("share");
  if (!owner || !(await perms.decide(tx, { kind: "device", deviceId }, "device.link")).allowed) return null;
  return { deviceId, ownerUserId: device.ownerUserId, organizationId, tokenHash: device.tokenHash };
}

/** Socket and HTTP authority have different lifetimes. The original frozen
 * object, not its fields alone, is the admission receipt for this process. */
export type SignedDeviceSocket = Readonly<
  DeviceRef & {
    transport: "socket";
    expiresAt: number;
    binding: NonNullable<DeviceRef["binding"]>;
    legacy?: undefined;
  }
>;
/** ADR-0104 transition mode: an unbound device admitted by its exchanged token. It has no binding, so the hub
 * treats it as a legacy peer (no control targets, checkout writers, park or replay authority). */
export type LegacyDeviceSocket = Readonly<
  DeviceRef & {
    transport: "socket";
    expiresAt: number;
    binding?: undefined;
    legacy: true;
  }
>;
export type VerifiedDeviceSocket = SignedDeviceSocket | LegacyDeviceSocket;
export type VerifiedDeviceHttp = Readonly<
  DeviceRef & {
    transport: "http";
    expiresAt: number;
    generation: number;
    keyId: string;
    /** ADR-0104: generation 0 and an empty key ID, admitted only where a caller opted in. */
    legacy?: true;
  }
>;
/** A legacy socket lives like a v0.6.8 link: until revocation, upgrade or loss of `device.link`, not until its JWT expires. */
export const LEGACY_SOCKET_EXPIRY = Number.MAX_SAFE_INTEGER;
type Authority = VerifiedDeviceSocket | VerifiedDeviceHttp;
const admissions = new WeakMap<DeviceRef, { perms: PermissionService; current?: () => boolean }>();

function verified<T extends Authority>(record: T, perms: PermissionService): T {
  const ref = Object.freeze(record);
  admissions.set(ref, { perms });
  return ref;
}

export function isVerifiedDeviceSocket(device: DeviceRef | undefined): device is VerifiedDeviceSocket {
  return !!device && admissions.has(device) && "transport" in device && device.transport === "socket";
}

export class DeviceAuthorityLost extends Error {
  constructor(readonly code: 4401 | 4403 | 4409 = 4403) {
    super("Device authority lost");
  }
}

/** Lock the device and its active owner before any mutable session, command
 * or browser resource. A socket can never fall back to HTTP authority.
 * Do not hold the lock across a network operation. */
export async function assertCurrentDeviceAuthority(
  tx: Tx,
  device: DeviceRef,
  transport: "socket" | "http" = "socket",
  lock: "share" | "update" = "share",
): Promise<void> {
  const admission = admissions.get(device);
  if (
    !admission ||
    !("transport" in device) ||
    device.transport !== transport ||
    tenantOf(tx).organizationId !== device.organizationId
  )
    throw new DeviceAuthorityLost();
  const ref = device as Authority;
  if (ref.legacy) {
    const legacy = await lockLegacyDevice(tx, admission.perms, device.deviceId, lock);
    if (!legacy || legacy.ownerUserId !== ref.ownerUserId) throw new DeviceAuthorityLost();
    if (ref.transport === "socket") assertLockedSocketCurrent(ref);
    else if (Date.now() >= ref.expiresAt) throw new DeviceAuthorityLost(4401);
    return;
  }
  const current = await lockLiveDevice(tx, admission.perms, device.deviceId, lock);
  if (!current || current.ownerUserId !== ref.ownerUserId) throw new DeviceAuthorityLost();
  const { keyId, generation } = ref.transport === "http" ? ref : ref.binding;
  if (current.keyId !== keyId || current.generation !== generation) throw new DeviceAuthorityLost();
  if (ref.transport === "socket") {
    if (current.connectionId !== ref.binding.connectionId) throw new DeviceAuthorityLost(4409);
    assertLockedSocketCurrent(ref);
  } else if (Date.now() >= ref.expiresAt) throw new DeviceAuthorityLost(4401);
}

/** After a row-lock wait, recheck the two facts the database lock cannot hold.
 * Caller must still own the device lock from assertCurrentDeviceAuthority. */
export function assertLockedSocketCurrent(device: DeviceRef) {
  if (!isVerifiedDeviceSocket(device) || !admissions.get(device)?.current?.())
    throw new DeviceAuthorityLost(4409);
  if (Date.now() >= device.expiresAt) throw new DeviceAuthorityLost(4401);
}

/** The device row comes first. A session or project lock can wait long
 * enough for the original JWT or socket to disappear. Roll back every
 * effect in that case, including after-commit callbacks. Only use this
 * helper for local database work. */
export function withDeviceSocket<T>(
  core: Pick<Core, "db">,
  device: VerifiedDeviceSocket,
  userId: string | null,
  perform: (tx: Tx) => Promise<T>,
): Promise<T> {
  return core.db.withTenant({ organizationId: device.organizationId, userId }, async (tx) => {
    await assertCurrentDeviceAuthority(tx, device);
    const value = await perform(tx);
    await assertCurrentDeviceAuthority(tx, device);
    return value;
  });
}

/** Acquire a fresh, short lock after an asynchronous boundary. The reply
 * is synchronous and has to target the same captured connection. */
export function sendDeviceReply(
  core: Pick<Core, "db">,
  device: VerifiedDeviceSocket,
  send: () => SendResult,
): Promise<SendResult> {
  return core.db.withTenant({ organizationId: device.organizationId, userId: null }, async (tx) => {
    await assertCurrentDeviceAuthority(tx, device);
    return send();
  });
}

/** ADR-0104: an unbound device JWT, only while transition mode is on and only for a caller that opted in. */
async function authenticateLegacyJwt(
  core: Core,
  perms: PermissionService,
  req: FastifyRequest,
  token: string,
  transport: "http" | "socket",
  claims: { deviceId: string; organizationId: string },
): Promise<Authority | null> {
  const jwtExpiry = decodeJwt(token).exp! * 1000;
  const { deviceId, organizationId } = claims;
  const ref = await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const current = await lockLegacyDevice(tx, perms, deviceId);
    if (!current) return null;
    const base = { deviceId, organizationId, ownerUserId: current.ownerUserId, legacy: true } as const;
    return transport === "socket"
      ? verified({ ...base, transport: "socket", expiresAt: LEGACY_SOCKET_EXPIRY } as const, perms)
      : verified(
          { ...base, transport: "http", expiresAt: jwtExpiry, generation: 0, keyId: "" } as const,
          perms,
        );
  });
  if (!ref || Date.now() >= jwtExpiry || !(await core.identity.verifyDeviceAccessToken(token))) return null;
  markDecided(req);
  req.device = ref;
  return ref;
}

/** Upgrade authenticates the JWT only. The socket needs a second, connection-specific proof.
 * `legacy` (ADR-0104) also admits an unbound device JWT while `OCW_ACCEPT_LEGACY_DEVICE_TOKEN` is on.
 * Key rotation, recovery and binding never pass it, so a token never authorizes a key. */
export async function authenticateDeviceJwt(
  core: Core,
  perms: PermissionService,
  req: FastifyRequest,
  token: string,
  transport: "http" | "socket",
  opts: { legacy?: boolean } = {},
): Promise<Authority | null> {
  req.device = undefined;
  req.deviceSocketKey = undefined;
  const started = Math.floor(Date.now() / 1000);
  const claims = await core.identity.verifyDeviceAccessToken(token);
  if (claims && !("keyId" in claims) && opts.legacy && core.env.OCW_ACCEPT_LEGACY_DEVICE_TOKEN)
    return authenticateLegacyJwt(core, perms, req, token, transport, claims);
  if (!claims || !("keyId" in claims)) return null;
  // verifyDeviceAccessToken already verified the signature and the strict ten-minute claims.
  const expiresAt = decodeJwt(token).exp! * 1000;
  const { deviceId, organizationId } = claims;
  const ref = await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const current = await lockLiveDevice(tx, perms, deviceId);
    if (!current || current.keyId !== claims.keyId || current.generation !== claims.generation) return null;
    if (transport === "socket") {
      if (!current.approvalId || !current.publicKey) return null;
      const [approval] = await tx
        .select({
          clientId: deviceEnrollments.clientId,
          target: deviceEnrollments.targetDeviceId,
        })
        .from(deviceEnrollments)
        .where(
          and(
            eq(deviceEnrollments.organizationId, organizationId),
            eq(deviceEnrollments.approvalId, current.approvalId),
            eq(deviceEnrollments.userId, current.ownerUserId),
            isNotNull(deviceEnrollments.consumedAt),
          ),
        )
        .for("share");
      if (!approval?.clientId || (approval.target !== null && approval.target !== deviceId)) return null;
      req.deviceSocketKey = {
        publicKey: current.publicKey,
        fingerprint: claims.keyId,
        clientId: approval.clientId,
      };
      return verified(
        {
          transport: "socket",
          deviceId,
          organizationId,
          ownerUserId: current.ownerUserId,
          expiresAt,
          binding: Object.freeze({
            generation: claims.generation,
            connectionId: randomUUID(),
            keyId: claims.keyId,
          }),
        } as const,
        perms,
      );
    }
    return verified(
      {
        transport: "http",
        deviceId,
        organizationId,
        ownerUserId: current.ownerUserId,
        expiresAt,
        generation: current.generation,
        keyId: current.keyId,
      } as const,
      perms,
    );
  });
  // A lock wait may have crossed the token deadline. Do not cache a rejected principal.
  if (
    !ref ||
    Date.now() >= expiresAt ||
    (Math.floor(Date.now() / 1000) !== started && !(await core.identity.verifyDeviceAccessToken(token)))
  )
    return null;
  markDecided(req);
  req.device = ref;
  return ref;
}

/** Claim the connection only after both proof and hello. Recheck every mutable input under the row lock. */
export async function claimDeviceSocket(
  core: Core,
  perms: PermissionService,
  device: VerifiedDeviceSocket,
  key: FastifyRequest["deviceSocketKey"],
  pending: () => boolean,
  currentSocket: () => boolean,
) {
  const admission = admissions.get(device);
  if (!admission || admission.current || !isVerifiedDeviceSocket(device)) return null;
  if (device.legacy) {
    // A legacy link never holds the connection column: that is the signed binding's (ADR-0078).
    const ok = await core.db.withTenant(
      { organizationId: device.organizationId, userId: null },
      async (tx) => {
        const current = await lockLegacyDevice(tx, perms, device.deviceId, "update");
        return pending() && !!current && current.ownerUserId === device.ownerUserId;
      },
    );
    if (!ok) return null;
    admission.current = currentSocket;
    return { previous: null };
  }
  const { binding, organizationId, deviceId } = device;
  const claimed = await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const current = await lockLiveDevice(tx, perms, deviceId, "update");
    if (!pending() || !current || current.ownerUserId !== device.ownerUserId) return null;
    if (
      !key ||
      Date.now() >= device.expiresAt ||
      current.generation !== binding.generation ||
      current.keyId !== binding.keyId ||
      current.keyId !== key.fingerprint ||
      current.publicKey !== key.publicKey
    )
      return null;
    await tx
      .update(devices)
      .set({ currentConnectionId: binding.connectionId })
      .where(eq(devices.id, deviceId));
    if (!pending() || Date.now() >= device.expiresAt) throw new Error("Device admission expired");
    return { previous: current.connectionId };
  });
  if (claimed) admission.current = currentSocket;
  return claimed;
}

/**
 * The device JWT check both routes share (07.17.1.1 PD-05): a JWT only, never the long-lived device token. Also the
 * guard of the skills bundle route (07.27-13), so the two never drift apart.
 */
export function deviceJwtOnly(core: Core, perms: PermissionService) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const token = bearerValue(req.headers);
    const found =
      token && looksLikeJwt(token)
        ? await authenticateDeviceJwt(core, perms, req, token, "http", { legacy: true })
        : null;
    if (!found) {
      req.device = undefined;
      return reply.code(401).send({ error: { code: "unauthorized", message: "Invalid device token" } });
    }
  };
}
