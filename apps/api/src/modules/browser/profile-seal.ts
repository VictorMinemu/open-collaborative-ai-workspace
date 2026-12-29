import { createHash, timingSafeEqual } from "node:crypto";
import { canonicalJson, LocalFactor } from "@ocw/contracts";
import { secrets, type signinPrivateHolds, signinProfiles, type Tx, tenantOf } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { conflict, notFound } from "../../lib/errors";
import { configuredFactor, verifyPrivateFactor } from "./private-factor";
import { enabledService } from "./profile-services";

export type ProfileRow = typeof signinProfiles.$inferSelect;
type Binding = Pick<ProfileRow, "organizationId" | "userId" | "id" | "origin" | "revision" | "kind">;
const Fields = z.strictObject({
  purpose: z.literal("signin_profile_v1"),
  factor: LocalFactor.optional(),
  username: z.string().min(1).max(512),
  password: z.string().min(1).max(4096),
});
type Material = Pick<z.infer<typeof Fields>, "username" | "password" | "factor">;

export function profileAad(p: Binding) {
  return canonicalJson([
    "ocw.signin_profile.v1",
    p.organizationId,
    p.userId,
    p.id,
    p.kind,
    p.origin,
    p.revision,
  ]);
}
function protect(fields: Material) {
  return JSON.stringify(
    Fields.parse({
      purpose: "signin_profile_v1",
      username: fields.username,
      password: fields.password,
      factor: fields.factor,
    }),
  );
}
function own(tx: Tx, p: Binding) {
  const { organizationId, userId } = tenantOf(tx);
  if (p.organizationId !== organizationId || p.userId !== userId) throw notFound();
}
export async function sealProfile(core: Core, tx: Tx, p: Binding, fields: Material) {
  own(tx, p);
  return core.secrets.putSealed(tx, {
    kind: "signin_profile",
    name: `signin:${p.id}`,
    value: protect(fields),
    aad: profileAad(p),
  });
}
/** The owner's own username and password, for the platform to write into the exact page they are for (ADR-0152). */
export async function openProfile(core: Core, tx: Tx, p: ProfileRow) {
  own(tx, p);
  const { username, password, factor } = Fields.parse(
    JSON.parse(await core.secrets.revealSealed(tx, p.secretId, profileAad(p))),
  );
  return { username, password, factor };
}
// Re-bind an audience edit to the next revision without exposing the current material to the caller.
// Even a complete replacement must authenticate the current reference to prevent overwriting a swapped seal.
export async function replaceProfileSeal(core: Core, tx: Tx, p: ProfileRow, fields?: Material) {
  own(tx, p);
  const [secret] = await tx
    .select({ id: secrets.id })
    .from(secrets)
    .where(
      and(eq(secrets.id, p.secretId), eq(secrets.kind, "signin_profile"), eq(secrets.createdBy, p.userId)),
    )
    .for("update");
  if (!secret) throw notFound();
  const current = await core.secrets
    .revealSealed(tx, p.secretId, profileAad(p))
    .then((raw) => Fields.parse(JSON.parse(raw)))
    .catch(() => {
      throw conflict("This sign-in needs to be recreated.", "signin_unavailable");
    });
  await core.secrets.replaceSealed(
    tx,
    secret.id,
    protect(fields ?? current),
    profileAad({ ...p, revision: p.revision + 1 }),
  );
}

/** The fixture is an in-process test service. It only authenticates its own
 * dedicated, provisioned identity. Its result is a bounded workflow state.
 * No caller receives profile material, a verifier, or an authentication code. */
export async function verifyHeldService(
  core: Core,
  tx: Tx,
  hold: typeof signinPrivateHolds.$inferSelect,
  answer?: string,
) {
  const account = core.env.OCW_SIGNIN_FIXTURE_ACCOUNT;
  if (
    !account ||
    core.env.NODE_ENV !== "test" ||
    hold.state !== (answer === undefined ? "verifying" : "checking_factor") ||
    hold.userId !== tenantOf(tx).userId ||
    hold.sessionId !== tenantOf(tx).sessionId
  )
    return "manual";
  const [{ owner } = { owner: null }] = (
    await tx.execute<{ owner: string | null }>(
      sql`select app.signin_held_owner(${hold.generation}::uuid,${hold.sessionId}::uuid) as owner`,
    )
  ).rows;
  if (!owner) return "manual";
  // The caller keeps the exact grant and profile locked until verification
  // finishes. A separate read-only owner transaction preserves secret RLS.
  const check = async (ownerTx: Tx) => {
    const [profile] = await ownerTx
      .select()
      .from(signinProfiles)
      .where(
        and(
          eq(signinProfiles.id, hold.profileId),
          eq(signinProfiles.revision, hold.revision),
          eq(signinProfiles.userId, owner),
          isNull(signinProfiles.revokedAt),
        ),
      );
    if (
      !profile ||
      !enabledService(core.env, profile) ||
      Date.parse(profile.expiresAt) <= Date.now() ||
      Date.parse(hold.expiresAt) <= Date.now()
    )
      return "manual" as const;
    const fields = Fields.parse(
      JSON.parse(await core.secrets.revealSealed(ownerTx, profile.secretId, profileAad(profile))),
    );
    if (profile.factorEnabled !== !!fields.factor) return "manual" as const;
    // Only the independently provisioned group identity can be shared. The
    // personal service verifier and factor registration never authorize it.
    const shared = profile.kind === "shared";
    const verifier = shared ? core.env.OCW_SIGNIN_FIXTURE_SHARED_ACCOUNT : account;
    if (!verifier || (shared && (verifier === account || fields.factor))) return "manual" as const;
    if (fields.factor && !configuredFactor(core.env, profile.origin, fields.factor.enrollment))
      return "manual" as const;
    const mail =
      core.env.OCW_SIGNIN_FIXTURE_MAIL_KEY !== undefined ||
      core.env.OCW_SIGNIN_FIXTURE_MAIL_PORT !== undefined;
    if (
      mail &&
      (shared ||
        !core.env.OCW_SIGNIN_FIXTURE_MAIL_KEY ||
        !core.env.OCW_SIGNIN_FIXTURE_MAIL_PORT ||
        fields.username !== "person@signin.ocw.test" ||
        profile.userId !== hold.userId)
    )
      return "manual" as const;
    const next = mail ? ("mail" as const) : ("ready" as const);
    if (answer !== undefined) {
      const now = Date.now(),
        reference = core.env.OCW_SIGNIN_FIXTURE_FACTOR;
      if (
        !fields.factor ||
        !reference ||
        !verifyPrivateFactor({
          serviceId: profile.serviceId,
          revision: profile.serviceRevision,
          origin: profile.origin,
          currentUser: tenantOf(tx).userId ?? "",
          holder: hold.userId,
          state: hold.state,
          alreadyChecked: !!hold.factorAt,
          enrollment: fields.factor.enrollment,
          reference,
          answer,
          now,
          deadline: Date.parse(hold.expiresAt),
        })
      )
        return "manual" as const;
      // A single service-account time step cannot approve two different requests.
      const accepted = await core.bus.pub.set(
        `signin-factor:v1:${hold.organizationId}:${hold.profileId}:${Math.floor(now / 30000)}`,
        "used",
        { condition: "NX", expiration: { type: "EX", value: 60 } },
      );
      return accepted === "OK" ? next : ("manual" as const);
    }
    const actual = createHash("sha256")
      .update(canonicalJson([fields.username, fields.password]))
      .digest();
    try {
      if (!timingSafeEqual(actual, Buffer.from(verifier, "hex"))) return "manual" as const;
      return profile.factorEnabled ? ("factor" as const) : next;
    } finally {
      actual.fill(0);
    }
  };
  return owner === hold.userId
    ? check(tx)
    : core.db.withTenant({ organizationId: hold.organizationId, userId: owner }, check);
}
