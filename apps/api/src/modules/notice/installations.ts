import { createHmac, randomUUID } from "node:crypto";
import {
  type NativeAvailability,
  NativeBinding,
  type NativeRegistration,
  type NativeRetirement,
  type NativeRotation,
  NativeStatus,
  type NativeStatusRequest,
  nativeApplication,
} from "@ocw/contracts";
import { nativeDeliveries as alerts, nativeInstallations as devices, type Tx } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { decodeKey } from "../../config/env";
import type { AuthContext, Core } from "../../core";
import { randomToken, safeEqual, sha256Hex } from "../../lib/crypto";
import { conflict, forbidden, notFound } from "../../lib/errors";
import { nativeCapabilities } from "./native-push";

export type Installation = typeof devices.$inferSelect;
type Login = Pick<AuthContext, "organizationId" | "userId" | "sessionId">;
type Key = Pick<
  Installation,
  | "organizationId"
  | "ownerUserId"
  | "id"
  | "loginId"
  | "generation"
  | "platform"
  | "environment"
  | "appId"
  | "revision"
>;
const currentConsent = 1;
const lifetime = 30 * 24 * 60 * 60 * 1000;
const unavailable = () => conflict("This device binding is unavailable.", "native_binding_unavailable");
type Reason = "owner" | "offline" | "inactive" | "provider" | "unreadable";
export function availability(core: Core): NativeAvailability {
  // A sandbox token is accepted only on a disposable stack. The provider
  // configuration supplies the independent production capabilities.
  const local = core.env.NODE_ENV === "test" && core.env.OCW_TEST_ROUTES === "on";
  return local && !core.env.OCW_NATIVE_APNS && !core.env.OCW_NATIVE_FCM
    ? { ios: "sandbox", android: "sandbox" }
    : nativeCapabilities(core.env, core.secretStore);
}

function bindingKey(d: Key) {
  return JSON.stringify([
    "native_push",
    currentConsent,
    d.organizationId,
    d.ownerUserId,
    d.loginId,
    d.id,
    d.generation,
    d.platform,
    d.environment,
    d.appId,
    d.revision,
  ]);
}
const canonicalToken = (device: NativeRegistration) =>
  device.platform === "ios" ? device.token.toLowerCase() : device.token;
function fingerprint(core: Core, d: Pick<Key, "platform" | "appId" | "environment">, token: string) {
  const master = decodeKey(core.env.OCW_ENCRYPTION_KEY);
  if (!master) throw unavailable();
  return createHmac("sha256", master)
    .update(JSON.stringify(["native_push_token", d.platform, d.appId, d.environment, token]))
    .digest("hex");
}
function retirementDigest(input: NativeRetirement) {
  return sha256Hex(
    JSON.stringify([
      "native-retire",
      input.installationId,
      input.generation,
      input.revision,
      input.retireProof,
    ]),
  );
}
function operationalDigest(d: Key, proof: string) {
  return sha256Hex(JSON.stringify(["native-current", bindingKey(d), proof]));
}
export async function installationLoginActive(core: Core, who: Login) {
  return (
    (await core.identity.isSessionActive(who.sessionId, who)) &&
    (await core.identity.isMemberActive(who.organizationId, who.userId))
  );
}
export function installationMatches(core: Core, d: Installation) {
  return (
    !d.revokedAt &&
    d.secretId !== null &&
    d.proofDigest !== null &&
    d.retireDigest !== null &&
    Date.parse(d.expiresAt) > Date.now() &&
    nativeApplication[d.environment] === d.appId &&
    availability(core)[d.platform] === d.environment
  );
}

/** Token bytes are opened only at the final, current delivery claim. */
export async function installationToken(core: Core, tx: Tx, d: Installation) {
  if (!d.secretId || !installationMatches(core, d)) return null;
  try {
    const raw = await core.secrets.revealSealed(tx, d.secretId, bindingKey(d));
    const parsed = JSON.parse(raw) as unknown;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !("consentVersion" in parsed) ||
      parsed.consentVersion !== currentConsent ||
      !("token" in parsed) ||
      typeof parsed.token !== "string" ||
      !safeEqual(fingerprint(core, d, parsed.token), d.tokenKey)
    )
      return null;
    return parsed.token;
  } catch {
    return null;
  }
}

export async function retireInstallation(core: Core, tx: Tx, d: Installation, reason: Reason) {
  if (d.revokedAt || !d.secretId) return;
  const [row] = await tx
    .update(devices)
    .set({
      revokedAt: sql`clock_timestamp()`,
      secretId: null,
      proofDigest: null,
      retireDigest: null,
      retireUntil: null,
      tokenKey: sha256Hex(randomToken()),
    })
    .where(
      and(
        eq(devices.id, d.id),
        eq(devices.revision, d.revision),
        eq(devices.secretId, d.secretId),
        isNull(devices.revokedAt),
      ),
    )
    .returning({ id: devices.id });
  if (!row) return;
  await skipSuperseded(tx, d);
  await core.secrets.remove(tx, d.secretId);
  await core.audit.record(tx, {
    action: "native.retired",
    resourceId: d.id,
    resourceType: "native_installation",
    metadata: { reason, revision: d.revision },
  });
}
async function skipSuperseded(tx: Tx, d: Installation) {
  await tx
    .update(alerts)
    .set({ state: "skipped" })
    .where(and(eq(alerts.installationId, d.id), eq(alerts.revision, d.revision), eq(alerts.state, "queued")));
}
async function current(core: Core, tx: Tx, who: Login, request: NativeStatusRequest, allowRevoked = false) {
  const [d] = await tx
    .select()
    .from(devices)
    .where(
      and(
        eq(devices.id, request.installationId),
        eq(devices.loginId, who.sessionId),
        eq(devices.ownerUserId, who.userId),
        eq(devices.generation, request.generation),
        eq(devices.revision, request.revision),
      ),
    )
    .for("update");
  if (!d || !(await installationLoginActive(core, who))) throw notFound();
  if (allowRevoked && d.revokedAt) return d;
  if (
    !d.proofDigest ||
    !safeEqual(d.proofDigest, operationalDigest(d, request.proof)) ||
    (!allowRevoked && !installationMatches(core, d))
  )
    throw notFound();
  return d;
}
export async function installationStatus(core: Core, tx: Tx, who: Login, input: NativeStatusRequest) {
  const row = await current(core, tx, who, input);
  return NativeStatus.parse({
    active: true,
    installationId: row.id,
    generation: row.generation,
    revision: row.revision,
    expiresAt: new Date(row.expiresAt).toISOString(),
  });
}
export async function revokeInstallation(core: Core, tx: Tx, who: Login, request: NativeStatusRequest) {
  const row = await current(core, tx, who, request, true);
  await retireInstallation(core, tx, row, "owner");
  return { active: false as const };
}

export async function registerInstallation(
  core: Core,
  tx: Tx,
  who: AuthContext,
  device: NativeRegistration | NativeRotation,
) {
  if (who.clientKind !== "mobile") throw forbidden();
  const old = "installationId" in device ? await current(core, tx, who, device) : undefined;
  if (
    old &&
    (old.platform !== device.platform || old.appId !== device.appId || old.environment !== device.environment)
  )
    throw notFound();
  if (availability(core)[device.platform] !== device.environment) throw unavailable();
  if (!(await installationLoginActive(core, who))) throw notFound();
  const key: Key = {
    organizationId: who.organizationId,
    ownerUserId: who.userId,
    loginId: who.sessionId,
    id: old?.id ?? randomUUID(),
    generation: old?.generation ?? randomUUID(),
    revision: (old?.revision ?? 0) + 1,
    platform: device.platform,
    appId: device.appId,
    environment: device.environment,
  };
  const now = Date.now();
  const expiresAt = new Date(now + lifetime).toISOString();
  const result = NativeBinding.parse({
    installationId: key.id,
    generation: key.generation,
    revision: key.revision,
    proof: randomToken(),
    retireProof: randomToken(),
    expiresAt,
  });
  const token = canonicalToken(device);
  const value = JSON.stringify({ consentVersion: device.consent.version, token });
  const secretId = await core.secrets.putSealed(tx, {
    name: "Native notifications",
    kind: "native_push",
    value,
    aad: bindingKey(key),
  });
  const fields = {
    secretId,
    tokenKey: fingerprint(core, key, token),
    consentedAt: new Date(now).toISOString(),
    expiresAt,
    proofDigest: operationalDigest(key, result.proof),
    retireDigest: retirementDigest(result),
    retireUntil: expiresAt,
  };
  if (old) {
    if (!old.secretId) throw notFound();
    const [updated] = await tx
      .update(devices)
      .set({ ...fields, revision: key.revision })
      .where(and(eq(devices.id, old.id), eq(devices.revision, old.revision), isNull(devices.revokedAt)))
      .returning({ id: devices.id });
    if (!updated) throw notFound();
    await skipSuperseded(tx, old);
    await core.secrets.remove(tx, old.secretId);
  } else {
    // A cross-tenant collision must also roll back the provisional seal.
    const [created] = await tx
      .insert(devices)
      .values({ ...key, ...fields })
      .onConflictDoNothing()
      .returning({ id: devices.id });
    if (!created) throw unavailable();
  }
  if (!(await installationLoginActive(core, who))) throw notFound();
  await core.audit.record(tx, {
    action: old ? "native.rotated" : "native.registered",
    resourceType: "native_installation",
    resourceId: key.id,
    metadata: { revision: key.revision, consentVersion: currentConsent },
  });
  return result;
}

type OwnerRow = { organization_id: string; user_id: string; installation_id: string };
async function retireMatching(
  core: Core,
  pointer: OwnerRow,
  match: (row: Installation) => Promise<boolean>,
  reason: Reason,
) {
  const owner = { organizationId: pointer.organization_id, userId: pointer.user_id };
  await core.db.withTenant(owner, async (tx) => {
    const [row] = await tx
      .select()
      .from(devices)
      .where(
        and(
          eq(devices.id, pointer.installation_id),
          eq(devices.ownerUserId, owner.userId),
          isNull(devices.revokedAt),
        ),
      )
      .for("update");
    if (row && (await match(row))) await retireInstallation(core, tx, row, reason);
  });
}
export async function retireByProof(core: Core, request: NativeRetirement) {
  const digest = retirementDigest(request);
  const { rows } = await core.db.pool.query<OwnerRow>(
    "select * from app.native_retirement_owner($1::uuid,$2::uuid,$3::integer,$4::text)",
    [request.installationId, request.generation, request.revision, digest],
  );
  if (rows[0])
    await retireMatching(
      core,
      rows[0],
      async (d) =>
        Boolean(
          d.generation === request.generation &&
            d.revision === request.revision &&
            d.retireUntil &&
            Date.parse(d.retireUntil) > Date.now() &&
            d.retireDigest &&
            safeEqual(d.retireDigest, digest),
        ),
      "offline",
    );
}
export async function retireInactiveDevices(core: Core) {
  const { rows } = await core.db.pool.query<OwnerRow>("select * from app.inactive_native_installations(128)");
  for (const pointer of rows)
    await retireMatching(
      core,
      pointer,
      async (d) =>
        Date.parse(d.expiresAt) <= Date.now() ||
        !(await installationLoginActive(core, {
          organizationId: d.organizationId,
          userId: d.ownerUserId,
          sessionId: d.loginId,
        })),
      "inactive",
    );
}
