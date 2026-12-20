import { type DevicePlatform, EventTypes, LegacyDeviceEnrollment } from "@ocw/contracts";
import { deviceEnrollments, devices } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { randomToken, sha256Hex } from "../../lib/crypto";
import { badRequest, gone } from "../../lib/errors";
import { memberDirectory } from "../organization";
import {
  bindDeviceIdentity,
  type DeviceBinding,
  identityFailure,
  invalidDeviceGrant,
  type SignedEnrollment,
} from "./device-identity";

/** Case/separator-insensitive form that is hashed (users type codes by hand). */
export function normalizePairingCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** A typed code selects the owner of the upcoming review. Claim it once before publishing
 * the candidate. An interrupted start needs a fresh code, never an unreviewed identity. */
export async function claimTypedCode(core: Core, code: string) {
  const codeHash = sha256Hex(normalizePairingCode(code));
  const row = await core.db.lookups.deviceEnrollmentByCodeHash(codeHash);
  if (!row) throw badRequest("This pairing code is not valid", "invalid_code");
  const used = () => gone("This pairing code was already used", "code_used");
  if (row.consumedAt) throw used();
  const { organizationId, userId } = row;
  const owner = { organizationId, userId };
  return core.db.withTenant(owner, async (tx) => {
    const [claimed] = await tx
      .update(deviceEnrollments)
      .set({ consumedAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(deviceEnrollments.codeHash, codeHash),
          eq(deviceEnrollments.intent, "legacy"),
          eq(deviceEnrollments.organizationId, organizationId),
          eq(deviceEnrollments.userId, userId),
          isNull(deviceEnrollments.approvalId),
          isNull(deviceEnrollments.consumedAt),
          sql`${deviceEnrollments.expiresAt} > clock_timestamp()`,
        ),
      )
      .returning({ id: deviceEnrollments.userId });
    if (!claimed) {
      if (Date.parse(row.expiresAt) <= Date.now())
        throw gone("This pairing code expired. Create a new one in Settings › Devices", "code_expired");
      throw used();
    }
    return owner;
  });
}

/** Only the approved candidate can complete enrollment. Commit binding and its audit together. */
export async function enrollWithCodeHash(
  core: Core,
  codeHash: string,
  opts: SignedEnrollment & { fromTypedCode?: true },
): Promise<DeviceBinding> {
  if (opts.via !== "signed") throw invalidDeviceGrant();
  try {
    const enrollment = await core.db.lookups.deviceEnrollmentByCodeHash(codeHash);
    if (!enrollment || enrollment.consumedAt || Date.parse(enrollment.expiresAt) <= Date.now())
      throw invalidDeviceGrant();
    const { organizationId, userId } = enrollment;
    return await core.db.withTenant({ organizationId, userId }, async (tx) => {
      const binding = await bindDeviceIdentity(core, tx, codeHash, opts);
      if (opts.fromTypedCode) {
        await core.audit.record(tx, {
          action: "device.enrolled",
          resourceType: "device",
          resourceId: binding.deviceId,
          deviceId: binding.deviceId,
          metadata: { name: opts.name, platform: opts.platform, via: "code" },
        });
      }
      return binding;
    });
  } catch (error) {
    identityFailure(error);
  }
}

/**
 * ADR-0104 transition mode only: an approved v0.6.8-style device-code pairing (no key) creates an unbound device
 * with only the SHA-256 of a new `ocwd_` token and returns the token exactly once. Consumes the `legacy` enrollment
 * row of that pairing only; a signed intent is never touched. Audited `device.enrolled` with `legacy: true`.
 *
 * Errors: unknown hash → 400 `invalid_code` (approval not committed yet); consumed → 410 `code_used`; expired →
 * 410 `code_expired`.
 */
export async function enrollLegacyDevice(
  core: Core,
  codeHash: string,
  opts: { name: string; platform: DevicePlatform },
): Promise<LegacyDeviceEnrollment> {
  const { name, platform } = opts;
  const enrollment = await core.db.lookups.deviceEnrollmentByCodeHash(codeHash);
  if (!enrollment) throw badRequest("This pairing code is not valid", "invalid_code");
  if (enrollment.consumedAt) throw gone("This pairing code was already used", "code_used");
  if (Date.parse(enrollment.expiresAt) <= Date.now())
    throw gone("This pairing code expired. Start a new pairing", "code_expired");
  const deviceToken = `ocwd_${randomToken(32)}`;
  const { organizationId, userId } = enrollment;
  // Read first and optional: once the enrollment is consumed, the token in this answer is the only copy.
  const organizationName = await core.identity.organizationName(organizationId).catch(() => null);
  const enrolled = await core.db.withTenant({ organizationId, userId }, async (tx) => {
    const consumed = await tx
      .update(deviceEnrollments)
      .set({ consumedAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(deviceEnrollments.codeHash, codeHash),
          eq(deviceEnrollments.intent, "legacy"),
          isNull(deviceEnrollments.approvalId),
          isNull(deviceEnrollments.consumedAt),
          sql`${deviceEnrollments.expiresAt} > clock_timestamp()`,
        ),
      )
      .returning({ codeHash: deviceEnrollments.codeHash });
    if (consumed.length === 0) throw gone("This pairing code was already used", "code_used");
    const [row] = await tx
      .insert(devices)
      .values({ organizationId, ownerUserId: userId, name, platform, tokenHash: sha256Hex(deviceToken) })
      .returning({ id: devices.id, name: devices.name, status: devices.status });
    if (!row) throw new Error("Legacy device unavailable");
    await core.audit.record(tx, {
      action: "device.enrolled",
      resourceType: "device",
      resourceId: row.id,
      deviceId: row.id,
      metadata: { name, platform, via: "device_code", legacy: true },
    });
    await core.realtime.appendEvent(tx, `org:${organizationId}`, EventTypes.deviceUpdated, {
      deviceId: row.id,
      status: row.status,
      changed: true,
    });
    const ownerName = (await memberDirectory(tx)).get(userId)?.displayName ?? null;
    return { deviceId: row.id, name: row.name, ownerName };
  });
  const optional = (key: "name" | "webUrl" | "organizationName" | "ownerName", value: string | null) =>
    value && LegacyDeviceEnrollment.shape[key].safeParse(value).success ? { [key]: value } : {};
  return {
    deviceId: enrolled.deviceId,
    organizationId,
    deviceToken,
    ...optional("name", enrolled.name),
    ...optional("webUrl", core.env.OCW_PUBLIC_WEB_URL.replace(/\/+$/u, "")),
    ...optional("organizationName", organizationName),
    ...optional("ownerName", enrolled.ownerName),
  };
}
