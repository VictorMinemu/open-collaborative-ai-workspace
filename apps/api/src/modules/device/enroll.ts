import { deviceEnrollments } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { badRequest, gone } from "../../lib/errors";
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
