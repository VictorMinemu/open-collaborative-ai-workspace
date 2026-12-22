import {
  type DeviceGrantApprovalExpired,
  type DevicePlatform,
  type DeviceRotationChallenge,
  type DeviceRotationProof,
  EnrollDeviceRequest,
  EventTypes,
} from "@ocw/contracts";
import { deviceEnrollments, devices, orgMembers, type Tx, tenantOf } from "@ocw/db";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { badRequest, HttpError } from "../../lib/errors";
import { createPermissionService, orgResource } from "../organization";
import { assertCurrentDeviceAuthority, DeviceAuthorityLost, type VerifiedDeviceHttp } from "./auth";
import {
  isVerifiedEnrollmentProof,
  isVerifiedRecoveryProof,
  type VerifiedEnrollmentProof,
  type VerifiedRecoveryProof,
  verifyRotationProof,
} from "./device-proof";
import { retireDeviceGeneration } from "./hub";
import { type OfflineCheck, reconcileAfterCommit } from "./session-reconciliation";

export interface DeviceBinding {
  organizationId: string;
  deviceId: string;
  generation: number;
  /** An identifier for a fresh recovery challenge. It grants no authority. */
  recoveryId: string;
}

export interface SupersededIdentity {
  organizationId: string;
  deviceId: string;
  generation: number;
  connectionId: string | null;
}

export interface SignedEnrollment {
  via: "signed";
  name: string;
  platform: DevicePlatform;
  proof: VerifiedEnrollmentProof;
  /** Server-generated before activation so the client can recover an ambiguous reply. */
  newDeviceId?: string;
  /** ADR-0110: an upgrade authorized by the device's own v0.6.8 token (its SHA-256). The binding
   * succeeds only while that exact token is still the device's credential, and clears it. */
  legacyTokenHash?: string;
  onSuperseded?: (old: SupersededIdentity) => Promise<void> | void;
  checkOffline?: OfflineCheck;
}

const deviceDetails = EnrollDeviceRequest.pick({ name: true, platform: true });
export const invalidDeviceGrant = () => badRequest("Device approval is invalid or expired", "invalid_grant");

// A database failure may include query parameters. Keep both invalid grants and infrastructure failures opaque.
export function identityFailure(error: unknown): never {
  const e = error as { code?: string; cause?: { code?: string } } | null;
  if (
    error instanceof DeviceAuthorityLost ||
    (error instanceof HttpError && error.code === "invalid_grant") ||
    e?.code === "23505" ||
    e?.cause?.code === "23505"
  )
    throw invalidDeviceGrant();
  throw new Error("Device identity transaction failed");
}

async function requireApprover(core: Core, tx: Tx, userId: string) {
  const [member] = await tx
    .select({ id: orgMembers.id })
    .from(orgMembers)
    .where(
      and(
        eq(orgMembers.organizationId, tenantOf(tx).organizationId),
        eq(orgMembers.userId, userId),
        isNull(orgMembers.deactivatedAt),
      ),
    )
    .for("share");
  if (
    !member ||
    !(await createPermissionService(core).decide(tx, { kind: "user", userId }, "device.pair", orgResource()))
      .allowed
  )
    throw invalidDeviceGrant();
}

const live = (expiresAt: number) => sql`extract(epoch from clock_timestamp()) * 1000 < ${expiresAt}`;

/**
 * The tenant and owner come from the enrollment lookup. Lock the approved request, its existing
 * target when present, then the owner. Recheck permission and both deadlines after lock waits.
 * Any failure must escape the enclosing withTenant transaction so the claim rolls back too.
 */
export async function bindDeviceIdentity(
  core: Core,
  tx: Tx,
  codeHash: string,
  options: SignedEnrollment,
): Promise<DeviceBinding> {
  const { organizationId, userId, afterCommit } = tenantOf(tx);
  const { proof, onSuperseded } = options;
  if (!isVerifiedEnrollmentProof(proof)) throw invalidDeviceGrant();
  const c = proof.challenge;
  if (
    c.organizationId !== organizationId ||
    c.ownerUserId !== userId ||
    c.origin !== new URL(core.env.OCW_PUBLIC_API_URL).origin
  )
    throw invalidDeviceGrant();
  const details = deviceDetails.safeParse({ name: options.name, platform: options.platform });
  if (!details.success) throw invalidDeviceGrant();
  if (options.legacyTokenHash !== undefined && c.purpose !== "upgrade") throw invalidDeviceGrant();

  const approved = and(
    eq(deviceEnrollments.organizationId, organizationId),
    eq(deviceEnrollments.userId, userId),
    eq(deviceEnrollments.codeHash, codeHash),
    eq(deviceEnrollments.approvalId, c.approvalId),
    eq(deviceEnrollments.clientId, c.clientId),
    eq(deviceEnrollments.candidateFingerprint, c.fingerprint),
    eq(deviceEnrollments.intent, c.purpose),
    isNull(deviceEnrollments.consumedAt),
  );
  const [grant] = await tx
    .select({
      target: deviceEnrollments.targetDeviceId,
      expected: deviceEnrollments.expectedGeneration,
      current: deviceEnrollments.currentFingerprint,
    })
    .from(deviceEnrollments)
    .where(approved)
    .for("update");
  if (!grant) throw invalidDeviceGrant();

  let previous: SupersededIdentity | undefined;
  if (c.purpose === "new") {
    if (c.enrollmentId !== c.approvalId || grant.target !== null) throw invalidDeviceGrant();
  } else {
    const [target] = await tx
      .select({
        state: devices.identityState,
        generation: devices.keyGeneration,
        fingerprint: devices.keyFingerprint,
        connectionId: devices.currentConnectionId,
        tokenHash: devices.tokenHash,
      })
      .from(devices)
      .where(
        and(
          eq(devices.id, c.deviceId),
          eq(devices.organizationId, organizationId),
          eq(devices.ownerUserId, userId),
          isNull(devices.revokedAt),
        ),
      )
      .for("update");
    if (
      !target ||
      grant.target !== c.deviceId ||
      grant.expected !== target.generation ||
      grant.current !== target.fingerprint
    )
      throw invalidDeviceGrant();
    if (c.purpose === "upgrade") {
      if (
        target.state !== "unbound" ||
        target.generation !== 0 ||
        (options.legacyTokenHash !== undefined && target.tokenHash !== options.legacyTokenHash)
      )
        throw invalidDeviceGrant();
    } else if (
      target.state !== "bound" ||
      c.generation !== target.generation ||
      c.oldFingerprint !== target.fingerprint ||
      c.nextGeneration !== target.generation + 1 ||
      c.fingerprint === target.fingerprint
    )
      throw invalidDeviceGrant();
    if (
      c.purpose === "replace_lost_key" &&
      !(
        await createPermissionService(core).decide(
          tx,
          { kind: "device", deviceId: c.deviceId },
          "device.link",
        )
      ).allowed
    )
      throw invalidDeviceGrant();
    previous = {
      organizationId,
      deviceId: c.deviceId,
      generation: target.generation,
      connectionId: target.connectionId,
    };
  }
  await requireApprover(core, tx, userId);
  const [claim] = await tx
    .update(deviceEnrollments)
    .set({ consumedAt: sql`clock_timestamp()` })
    .where(and(approved, sql`${deviceEnrollments.expiresAt} > clock_timestamp()`, live(c.expiresAt)))
    .returning({ id: deviceEnrollments.approvalId });
  if (!claim) throw invalidDeviceGrant();

  const generation = c.purpose === "replace_lost_key" ? c.nextGeneration : 1;
  const values = {
    identityState: "bound" as const,
    publicKey: proof.publicKey,
    keyFingerprint: c.fingerprint,
    keyGeneration: generation,
    tokenHash: null,
    currentConnectionId: null,
    enrollmentRecoveryId: c.approvalId,
    status: "offline" as const,
  };
  const [bound] =
    c.purpose === "new"
      ? await tx
          .insert(devices)
          .values({
            ...details.data,
            organizationId,
            ownerUserId: userId,
            ...values,
            ...(options.newDeviceId ? { id: options.newDeviceId } : {}),
          })
          .returning({ id: devices.id })
      : await tx
          .update(devices)
          .set(values)
          .where(
            and(
              eq(devices.organizationId, organizationId),
              eq(devices.id, c.deviceId),
              eq(devices.ownerUserId, userId),
              isNull(devices.revokedAt),
              c.purpose === "upgrade"
                ? and(
                    eq(devices.identityState, "unbound"),
                    eq(devices.keyGeneration, 0),
                    isNull(devices.keyFingerprint),
                    options.legacyTokenHash !== undefined
                      ? eq(devices.tokenHash, options.legacyTokenHash)
                      : undefined,
                  )
                : and(
                    eq(devices.identityState, "bound"),
                    eq(devices.keyGeneration, c.generation),
                    eq(devices.keyFingerprint, c.oldFingerprint),
                  ),
            ),
          )
          .returning({ id: devices.id });
  if (!bound) throw invalidDeviceGrant();

  await core.audit.record(tx, {
    action: "device.identity_bound",
    resourceType: "device",
    resourceId: bound.id,
    deviceId: bound.id,
    metadata: {
      intent: c.purpose,
      generation,
      ...(options.legacyTokenHash !== undefined ? { via: "legacy_token" } : {}),
    },
  });
  await core.realtime.appendEvent(tx, `org:${organizationId}`, EventTypes.deviceUpdated, {
    deviceId: bound.id,
    status: "offline",
    changed: true,
  });
  if (previous && onSuperseded) {
    const old = previous;
    afterCommit(() => onSuperseded(old));
  }
  if (previous)
    await reconcileAfterCommit(
      core,
      tx,
      { organizationId, deviceId: bound.id, ownerUserId: c.ownerUserId },
      options.checkOffline,
    );
  return { organizationId, deviceId: bound.id, generation, recoveryId: c.approvalId };
}

/** Reuse the consumed owner's immutable client approval. The live key is on
 * the device and may be several generations newer than that approval. */
export async function rotationAuthority(tx: Tx, device: VerifiedDeviceHttp, lock: "share" | "update") {
  const { organizationId, ownerUserId, deviceId, keyId, generation } = device;
  if (!keyId || generation < 1 || generation >= 2_147_483_647) throw invalidDeviceGrant();
  await assertCurrentDeviceAuthority(tx, device, "http", lock);
  const [row] = await tx
    .select({
      recoveryId: deviceEnrollments.approvalId,
      clientId: deviceEnrollments.clientId,
      target: deviceEnrollments.targetDeviceId,
      publicKey: devices.publicKey,
      connectionId: devices.currentConnectionId,
    })
    .from(devices)
    .innerJoin(
      deviceEnrollments,
      and(
        eq(deviceEnrollments.approvalId, devices.enrollmentRecoveryId),
        eq(deviceEnrollments.organizationId, devices.organizationId),
        eq(deviceEnrollments.userId, devices.ownerUserId),
        isNotNull(deviceEnrollments.consumedAt),
      ),
    )
    .where(
      and(
        eq(devices.id, deviceId),
        eq(devices.organizationId, organizationId),
        eq(devices.ownerUserId, ownerUserId),
      ),
    );
  if (!row?.publicKey || !row.clientId || !row.recoveryId || (row.target !== null && row.target !== deviceId))
    throw invalidDeviceGrant();
  return {
    clientId: row.clientId,
    recoveryId: row.recoveryId,
    publicKey: row.publicKey,
    connectionId: row.connectionId,
    oldFingerprint: keyId,
  };
}

/** A JWT identifies the caller. Only both keys signing the same server-side
 * transcript may change the binding. Serialize with owner recovery and revoke. */
export async function rotateDeviceIdentity(
  core: Core,
  device: VerifiedDeviceHttp,
  c: DeviceRotationChallenge,
  publicKey: string,
  proof: DeviceRotationProof,
  checkOffline: OfflineCheck,
): Promise<DeviceBinding> {
  const { organizationId, deviceId, ownerUserId, generation } = device;
  if (
    c.organizationId !== organizationId ||
    c.ownerUserId !== ownerUserId ||
    c.deviceId !== deviceId ||
    c.generation !== generation ||
    c.origin !== new URL(core.env.OCW_PUBLIC_API_URL).origin
  )
    throw invalidDeviceGrant();
  return core.db
    .withTenant({ organizationId, userId: null }, async (tx) => {
      const current = await rotationAuthority(tx, device, "update");
      if (
        current.oldFingerprint !== c.oldFingerprint ||
        current.clientId !== c.clientId ||
        !verifyRotationProof(c, current.publicKey, publicKey, proof)
      )
        throw invalidDeviceGrant();
      const [changed] = await tx
        .update(devices)
        .set({
          publicKey,
          keyFingerprint: c.fingerprint,
          keyGeneration: c.nextGeneration,
          currentConnectionId: null,
          status: "offline",
        })
        .where(
          and(
            eq(devices.id, deviceId),
            eq(devices.organizationId, organizationId),
            eq(devices.ownerUserId, ownerUserId),
            eq(devices.identityState, "bound"),
            isNull(devices.revokedAt),
            eq(devices.keyGeneration, generation),
            eq(devices.keyFingerprint, c.oldFingerprint),
            eq(devices.enrollmentRecoveryId, current.recoveryId),
            live(Math.min(device.expiresAt, c.expiresAt)),
          ),
        )
        .returning({ id: devices.id });
      if (!changed) throw invalidDeviceGrant();
      await core.audit.record(tx, {
        action: "device.key_rotated",
        resourceType: "device",
        resourceId: deviceId,
        deviceId,
        userId: ownerUserId,
        actorKind: "device",
        actorId: deviceId,
        result: "success",
        metadata: { generation: c.nextGeneration },
      });
      await core.realtime.appendEvent(tx, `org:${organizationId}`, EventTypes.deviceUpdated, {
        deviceId,
        status: "offline",
        changed: true,
      });
      tenantOf(tx).afterCommit(() =>
        retireDeviceGeneration(core, { deviceId, generation, connectionId: current.connectionId }),
      );
      await reconcileAfterCommit(core, tx, { organizationId, deviceId, ownerUserId }, checkOffline);
      if (Date.now() >= Math.min(device.expiresAt, c.expiresAt)) throw invalidDeviceGrant();
      return { deviceId, organizationId, generation: c.nextGeneration, recoveryId: current.recoveryId };
    })
    .catch(identityFailure);
}

/** A fresh proof can read a committed binding or establish final expiry without
 * consuming an approval. Neither outcome can activate or replace a key. */
export async function recoverDeviceIdentity(
  core: Core,
  proof: VerifiedRecoveryProof,
): Promise<DeviceBinding | DeviceGrantApprovalExpired> {
  if (!isVerifiedRecoveryProof(proof)) throw invalidDeviceGrant();
  const c = proof.challenge;
  if (c.origin !== new URL(core.env.OCW_PUBLIC_API_URL).origin) throw invalidDeviceGrant();
  const { organizationId, ownerUserId: userId, deviceId, generation, approvalId: recoveryId } = c;
  return core.db
    .withTenant({ organizationId, userId }, async (tx) => {
      const [grant] = await tx
        .select({
          target: deviceEnrollments.targetDeviceId,
          expected: deviceEnrollments.expectedGeneration,
          fingerprint: deviceEnrollments.candidateFingerprint,
          intent: deviceEnrollments.intent,
          consumedAt: deviceEnrollments.consumedAt,
          expired: sql<boolean>`${deviceEnrollments.expiresAt} <= clock_timestamp()`,
        })
        .from(deviceEnrollments)
        .where(
          and(
            eq(deviceEnrollments.organizationId, organizationId),
            eq(deviceEnrollments.userId, userId),
            eq(deviceEnrollments.approvalId, recoveryId),
            eq(deviceEnrollments.clientId, c.clientId),
          ),
        )
        .for("share");
      // Rotation preserves the consumed approval and its original fingerprint. An
      // initial binding must match the approved key. A later generation must match
      // the exact live key below, never a historical key or a different grant.
      const approvedGeneration = (grant?.expected ?? 0) + 1;
      if (
        !grant ||
        (grant.target !== null && grant.target !== deviceId) ||
        generation < approvedGeneration ||
        (generation === approvedGeneration && grant.fingerprint !== c.fingerprint)
      )
        throw invalidDeviceGrant();
      if (!grant.consumedAt) {
        // The shared lock waits for a competing activation. Once this approval
        // has expired on the DB clock, its conditional claim cannot win later.
        if (!grant.expired || grant.intent === "legacy" || generation !== approvedGeneration)
          throw invalidDeviceGrant();
        await requireApprover(core, tx, userId);
        if (c.expiresAt <= Date.now()) throw invalidDeviceGrant();
        await core.audit.record(tx, {
          action: "device.pairing_expiry_confirmed",
          resourceType: "device_pairing",
          resourceId: recoveryId,
          deviceId: grant.target,
          metadata: { intent: grant.intent, generation },
        });
        return {
          error: "approval_expired" as const,
          approvalId: recoveryId,
          challengeId: c.challengeId,
          intent: grant.intent,
        };
      }
      const [bound] = await tx
        .select({ id: devices.id })
        .from(devices)
        .where(
          and(
            eq(devices.organizationId, organizationId),
            eq(devices.ownerUserId, userId),
            eq(devices.id, deviceId),
            eq(devices.identityState, "bound"),
            isNull(devices.revokedAt),
            eq(devices.keyGeneration, generation),
            eq(devices.keyFingerprint, c.fingerprint),
            eq(devices.publicKey, proof.publicKey),
            eq(devices.enrollmentRecoveryId, recoveryId),
          ),
        )
        .for("share");
      if (
        !bound ||
        !(await createPermissionService(core).decide(tx, { kind: "device", deviceId }, "device.link")).allowed
      )
        throw invalidDeviceGrant();
      await requireApprover(core, tx, userId);
      if (c.expiresAt <= Date.now()) throw invalidDeviceGrant();
      await core.audit.record(tx, {
        action: "device.identity_recovered",
        resourceType: "device",
        resourceId: deviceId,
        deviceId,
        metadata: { generation },
      });
      return { organizationId, deviceId, generation, recoveryId };
    })
    .catch(identityFailure);
}
