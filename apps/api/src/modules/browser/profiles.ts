import { randomUUID } from "node:crypto";
import {
  CreateSignInProfile,
  EventTypes,
  type ReplaceSignInProfile,
  type ShareSignInProfile,
  type SignInProfile,
  SignInProfiles,
  signInCreateAction,
  signInRemoveAction,
  signInReplaceAction,
  signInShareAction,
} from "@ocw/contracts";
import {
  signinProfileGrants as grants,
  orgMembers,
  signinProfiles as profiles,
  keyImportReceipts as receipts,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict, notFound } from "../../lib/errors";
import { confirmPrivateAction } from "../identity";
import type { SandboxdClient } from "../sandbox";
import { configuredFactor, factorOrigin } from "./private-factor";
import { effectiveProfileExpiry, profileDeadline } from "./profile-origin";
import { revokeDerivedSessions } from "./profile-revocation";
import { type ProfileRow, replaceProfileSeal, sealProfile } from "./profile-seal";
import { enabledService, serviceBinding } from "./profile-services";
import { maxDays } from "./sessions";

type Request = Parameters<typeof confirmPrivateAction>[1];
type Change =
  | { intent: "replace"; input: ReplaceSignInProfile }
  | { intent: "share"; input: ShareSignInProfile }
  | { intent: "remove"; input: { expectedRevision: number } };

const stale = () => conflict("This sign-in changed. Review the latest version.", "signin_changed");
const iso = (value: Date | string) => new Date(value).toISOString();
async function nowMs(tx: Tx) {
  const [time] = (
    await tx.execute<{ ms: string }>(
      sql`select floor(extract(epoch from clock_timestamp())*1000)::bigint as ms`,
    )
  ).rows;
  if (!time) throw stale();
  return Number(time.ms);
}
async function roster(tx: Tx, owner: string, recipients: string[]) {
  if (recipients.includes(owner)) throw notFound();
  const people = await tx
    .select({ id: orgMembers.userId })
    .from(orgMembers)
    .where(and(inArray(orgMembers.userId, [owner, ...recipients]), isNull(orgMembers.deactivatedAt)))
    .orderBy(asc(orgMembers.userId))
    .for("share");
  if (people.length !== recipients.length + 1) throw notFound();
}
async function changed(
  core: Core,
  tx: Tx,
  p: ProfileRow,
  recipients: string[],
  action: "created" | "replace" | "share" | "remove",
) {
  await core.audit.record(tx, {
    action: `signin_profile.${action}`,
    resourceType: "signin_profile",
    resourceId: p.id,
    metadata: { revision: p.revision, kind: p.kind },
  });
  for (const id of [...new Set([p.userId, ...recipients])].sort())
    await core.realtime.appendEvent(tx, `user:${id}`, EventTypes.signinProfileUpdated, { id: p.id });
}
async function grant(tx: Tx, p: ProfileRow, ids: string[]) {
  if (!ids.length) return;
  await tx.insert(grants).values(
    ids.map((recipientId) => ({
      organizationId: p.organizationId,
      userId: p.userId,
      profileId: p.id,
      revision: p.revision,
      recipientId,
      expiresAt: p.expiresAt,
    })),
  );
}
async function insertProfile(core: Core, tx: Tx, input: CreateSignInProfile, req?: Request) {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) throw notFound();
  const id = randomUUID();
  if (input.factor && !configuredFactor(core.env, input.origin, input.factor.enrollment)) throw stale();
  const recipients = input.kind === "shared" ? input.recipientIds : [];
  await roster(tx, userId, recipients);
  const now = await nowMs(tx);
  const expiresAt = profileDeadline(now, input.expiresAt, await maxDays(tx));
  if (req) await confirmPrivateAction(core, req, await signInCreateAction(input));
  const base = { organizationId, userId, id, origin: input.origin, kind: input.kind, revision: 1 };
  const secretId = await sealProfile(core, tx, base, input);
  const [p] = await tx
    .insert(profiles)
    .values({
      ...base,
      secretId,
      alias: input.alias,
      factorEnabled: !!input.factor,
      issuedAt: iso(new Date(now)),
      expiresAt,
      ...serviceBinding(core.env, input.origin),
    })
    .returning();
  if (!p) throw stale();
  await grant(tx, p, recipients);
  await changed(core, tx, p, recipients, "created");
  return { id, revision: p.revision };
}

export function createSignInProfile(core: Core, tx: Tx, req: Request, input: CreateSignInProfile) {
  return insertProfile(core, tx, input, req);
}

/** Only the approved subset of a live, locked receipt. The receipt and every
 * new personal profile share the caller's tenant transaction. */
export async function storeImportedSignIns(
  core: Core,
  tx: Tx,
  receiptId: string,
  sessionId: string,
  entries: readonly { ordinal: number; origin: string; username: string; password: string }[],
) {
  const { userId } = tenantOf(tx);
  if (!userId || !entries.length) throw stale();
  const [receipt] = await tx
    .update(receipts)
    .set({ status: "consumed" })
    .where(
      and(
        eq(receipts.id, receiptId),
        eq(receipts.sessionId, sessionId),
        eq(receipts.userId, userId),
        eq(receipts.status, "pending"),
        sql`${receipts.expiresAt}>clock_timestamp()`,
      ),
    )
    .returning();
  if (!receipt) throw stale();
  const expiresAt = iso(receipt.profileExpiresAt);
  const seen = new Set<number>();
  for (const row of entries) {
    if (!receipt.selection[row.ordinal - 1] || seen.has(row.ordinal)) throw stale();
    seen.add(row.ordinal);
    const host = new URL(row.origin).host;
    const alias = `${host.length <= 68 ? host : `…${host.slice(-67)}`} · ${row.ordinal}`;
    const input = CreateSignInProfile.safeParse({
      kind: "personal",
      alias,
      origin: row.origin,
      username: row.username,
      password: row.password,
      expiresAt,
    });
    if (!input.success) throw stale();
    await insertProfile(core, tx, input.data);
  }
}

export async function changeSignInProfile(
  core: Core,
  tx: Tx,
  req: Request,
  client: SandboxdClient | null,
  id: string,
  change: Change,
) {
  const { userId } = tenantOf(tx);
  if (!userId) throw notFound();
  const [p] = await tx
    .select()
    .from(profiles)
    .where(and(eq(profiles.id, id), eq(profiles.userId, userId), isNull(profiles.revokedAt)))
    .for("update");
  if (!p) throw notFound();
  if (p.revision !== change.input.expectedRevision) throw stale();
  if (change.intent === "share" && p.kind !== "shared") throw stale();
  if (change.intent === "replace") {
    const { factor, removeFactor } = change.input;
    if (
      (p.factorEnabled && !factor && !removeFactor) ||
      (removeFactor && (!p.factorEnabled || !!factor)) ||
      (factor && !configuredFactor(core.env, p.origin, factor.enrollment))
    )
      throw stale();
  }
  const old = (
    await tx
      .select({ id: grants.recipientId })
      .from(grants)
      .where(and(eq(grants.profileId, id), isNull(grants.revokedAt)))
      .orderBy(asc(grants.recipientId))
      .for("update")
  ).map((r) => r.id);
  const next = change.intent === "share" ? change.input.recipientIds : change.intent === "remove" ? [] : old;
  await roster(tx, userId, next);
  const now = await nowMs(tx);
  const days = await maxDays(tx);
  const renew = change.intent === "replace" ? change.input.expiresAt : undefined;
  const expiresAt = renew
    ? profileDeadline(now, renew, days)
    : effectiveProfileExpiry(p.issuedAt, p.expiresAt, days);
  if (
    change.intent !== "remove" &&
    Date.parse(expiresAt) <= now &&
    (change.intent !== "share" || next.length > 0)
  )
    throw stale();
  const action =
    change.intent === "replace"
      ? signInReplaceAction(id, change.input)
      : change.intent === "share"
        ? signInShareAction(id, change.input)
        : signInRemoveAction(id, p.revision);
  await confirmPrivateAction(core, req, await action);
  await revokeDerivedSessions(core, tx, p.id, client);
  await tx
    .update(grants)
    .set({ revokedAt: sql`clock_timestamp()` })
    .where(and(eq(grants.profileId, id), isNull(grants.revokedAt)));
  if (change.intent === "remove") {
    await tx.delete(profiles).where(eq(profiles.id, id));
    await core.secrets.remove(tx, p.secretId);
    await changed(core, tx, p, old, "remove");
    return { id, revision: p.revision };
  }
  await replaceProfileSeal(core, tx, p, change.intent === "replace" ? change.input : undefined);
  const [updated] = await tx
    .update(profiles)
    .set({
      revision: p.revision + 1,
      factorEnabled: change.intent === "replace" ? !!change.input.factor : p.factorEnabled,
      expiresAt,
      ...(renew ? { issuedAt: iso(new Date(now)) } : {}),
    })
    .where(and(eq(profiles.id, id), eq(profiles.revision, p.revision)))
    .returning();
  if (!updated) throw stale();
  await grant(tx, updated, next);
  await changed(core, tx, updated, [...old, ...next], change.intent);
  return { id, revision: updated.revision };
}

export async function listSignInProfiles(tx: Tx, core: Core): Promise<SignInProfiles> {
  const { userId } = tenantOf(tx);
  if (!userId) throw notFound();
  const days = await maxDays(tx);
  const now = await nowMs(tx);
  const own = await tx
    .select()
    .from(profiles)
    .where(and(eq(profiles.userId, userId), isNull(profiles.revokedAt)))
    .orderBy(desc(profiles.createdAt));
  const named = await tx
    .select({ profileId: grants.profileId, id: grants.recipientId })
    .from(grants)
    .innerJoin(orgMembers, eq(orgMembers.userId, grants.recipientId))
    .where(and(eq(grants.userId, userId), isNull(grants.revokedAt), isNull(orgMembers.deactivatedAt)))
    .orderBy(asc(grants.recipientId));
  const items: SignInProfile[] = [];
  const summary = (
    p: Pick<ProfileRow, "id" | "alias" | "origin" | "revision" | "serviceId" | "serviceRevision">,
    expiresAt: string,
  ) => ({
    id: p.id,
    alias: p.alias,
    origin: p.origin,
    revision: p.revision,
    expiresAt,
    status:
      Date.parse(expiresAt) <= now
        ? ("expired" as const)
        : enabledService(core.env, p)
          ? ("available" as const)
          : ("manual" as const),
  });
  for (const p of own) {
    const item = {
      ...summary(p, effectiveProfileExpiry(p.issuedAt, p.expiresAt, days)),
      factorEnabled: p.factorEnabled,
    };
    if (p.kind === "personal") items.push({ ...item, access: "personal" });
    else
      items.push({
        ...item,
        access: "shared",
        recipientIds: named.filter((g) => g.profileId === p.id).map((g) => g.id),
      });
  }
  const shared = await tx.execute<{
    id: string;
    alias: string;
    origin: string;
    service_id: string;
    service_revision: number;
    revision: number;
    expires_at: string;
  }>(sql`select * from app.signin_profile_options() order by id`);
  for (const row of shared.rows) {
    const item = summary(
      { ...row, serviceId: row.service_id, serviceRevision: row.service_revision },
      iso(row.expires_at),
    );
    if (item.status !== "expired") items.push({ ...item, access: "recipient" });
  }
  return SignInProfiles.parse({ items, maxDays: days, factorOrigin: factorOrigin(core.env) });
}
