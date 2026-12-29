import {
  APP_COMPANY_KIND,
  APP_LIMITS,
  type AppShareInput,
  type AppShares,
  type AppShareView,
  type AppUnshare,
} from "@ocw/contracts";
import {
  approvalRequests,
  appShareRequests,
  appShares,
  apps,
  orgMembers,
  orgUnits,
  type Tx,
  unitMemberships,
} from "@ocw/db";
import { and, count, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { forbidden, HttpError } from "../../lib/errors";
import { appAuthority } from "../mini-apps";
import { orgResource } from "../organization";
import { type AppActor, type Apps, auditActor, invalid, noApp } from "./context";
import { accessChanged, peopleOf } from "./live";
import { appRole, archiveApp, assertGrain, people } from "./store";

/**
 * Who has an app (ADR-0173). Its owner gives it to people and to teams they belong to, at once. The whole company needs
 * one administrator, who is asked only when the owner is not one. Taking access back never needs anybody. The row
 * policies of `app_shares` hold the same rules.
 */

const ownerOnly = () => forbidden("Only its owner decides who has this app.", "app_owner_only");
type Kind = (typeof appShares.$inferSelect)["targetKind"];
const KIND = { person: "person", team: "team", company: "organization" } as const;
const SHOWN = { person: "person", team: "team", organization: "company" } as const;
const targetOf = (actor: AppActor, t: { kind: keyof typeof KIND; id?: string | undefined }) => ({
  targetKind: KIND[t.kind] as Kind,
  targetId: t.kind === "company" ? actor.organizationId : t.id!,
});

/** The app for whoever manages its sharing: its owner, or an administrator. */
async function managed(tx: Tx, ctx: Apps, actor: AppActor, appId: string) {
  const [found] = await tx
    .select({ app: apps, role: appRole, left: orgMembers.deactivatedAt })
    .from(apps)
    .leftJoin(orgMembers, eq(orgMembers.userId, apps.ownerId))
    .where(and(eq(apps.id, appId), isNull(apps.archivedAt)));
  const { share: admin, draft } = await appAuthority(tx, ctx.perms, { userId: actor.userId });
  if (!found || (!found.role && !admin)) throw noApp();
  const owner = found.role === "owner";
  if (!owner && !admin) throw ownerOnly();
  return { app: found.app, owner, admin, draft, ownerLeft: found.left !== null };
}

/** Teams the person is in themselves: the ones they may share with. */
export async function ownTeams(tx: Tx, userId: string) {
  const mine = await tx
    .select({ id: orgUnits.id, name: orgUnits.name })
    .from(unitMemberships)
    .innerJoin(orgUnits, eq(orgUnits.id, unitMemberships.unitId))
    .where(and(eq(unitMemberships.userId, userId), ne(orgUnits.kind, "project")))
    .orderBy(orgUnits.name);
  const sizes = await teamSizes(
    tx,
    mine.map((t) => t.id),
  );
  return mine.map((t) => ({ ...t, members: sizes.get(t.id) ?? 0 }));
}
async function teamSizes(tx: Tx, ids: string[]): Promise<Map<string, number>> {
  if (!ids.length) return new Map();
  const { rows } = await tx.execute<{ id: string; n: number }>(sql`
    select t.id, count(distinct m.user_id)::int as n
      from app.org_units t join app.org_units u on t.id=any(u.path) and u.kind<>'project'
      join app.unit_memberships m on m.unit_id=u.id join app.org_members o on o.user_id=m.user_id and o.deactivated_at is null
     where t.id in (${sql.join(
       ids.map((id) => sql`${id}::uuid`),
       sql`,`,
     )}) group by t.id`);
  return new Map(rows.map((r) => [r.id, Number(r.n)]));
}

export async function sharesOf(tx: Tx, ctx: Apps, actor: AppActor, appId: string): Promise<AppShares> {
  const m = await managed(tx, ctx, actor, appId);
  const given = await tx
    .select()
    .from(appShares)
    .where(eq(appShares.appId, appId))
    .orderBy(appShares.createdAt);
  const ids = (kind: Kind) => given.filter((s) => s.targetKind === kind).map((s) => s.targetId);
  const persons = await people(tx, ids("person"));
  const teams = ids("team");
  const sizes = await teamSizes(tx, teams);
  const names = new Map(
    teams.length
      ? (
          await tx
            .select({ id: orgUnits.id, name: orgUnits.name })
            .from(orgUnits)
            .where(inArray(orgUnits.id, teams))
        ).map((t) => [t.id, t.name])
      : [],
  );
  const company = (role: string, waiting: boolean): AppShareView => ({
    kind: "company",
    id: null,
    name: "Everyone in the company",
    avatarUrl: null,
    members: null,
    role,
    waiting,
  });
  const views = given.map(({ targetKind, targetId, role }): AppShareView => {
    if (targetKind === "organization") return company(role, false);
    const person = persons.get(targetId);
    return {
      kind: SHOWN[targetKind],
      id: targetId,
      name: (targetKind === "person" ? person?.name : names.get(targetId)) ?? "Somebody who left",
      avatarUrl: person?.avatarUrl ?? null,
      members: targetKind === "team" ? (sizes.get(targetId) ?? 0) : null,
      role,
      waiting: false,
    };
  });
  const asked = await openCompanyRequest(tx, appId);
  return {
    shares: [...views, ...(asked?.live ? [company(asked.role, true)] : [])],
    canShare: m.owner && m.draft,
    companyNow: m.admin,
    canTransfer: m.owner || m.ownerLeft,
    teams: m.owner ? await ownTeams(tx, actor.userId) : [],
  };
}

async function openCompanyRequest(tx: Tx, appId: string) {
  const [found] = await tx
    .select({
      id: appShareRequests.id,
      role: appShareRequests.role,
      approvalId: appShareRequests.approvalId,
      live: sql<boolean>`${approvalRequests.status}='pending' and ${approvalRequests.expiresAt}>now()`,
    })
    .from(appShareRequests)
    .leftJoin(approvalRequests, eq(approvalRequests.id, appShareRequests.approvalId))
    .where(
      and(
        eq(appShareRequests.appId, appId),
        isNull(appShareRequests.agentId),
        isNull(appShareRequests.closedAt),
      ),
    );
  return found ? { ...found, live: found.live === true } : null;
}

/** Closes what is still being asked about an app: the owner thought better of it, or the app is gone. */
export async function withdraw(tx: Tx, ctx: Apps, appId: string, which: "company" | "all" = "company") {
  const closed = await tx
    .update(appShareRequests)
    .set({ closedAt: sql`now()` })
    .where(
      and(
        eq(appShareRequests.appId, appId),
        isNull(appShareRequests.closedAt),
        which === "company" ? isNull(appShareRequests.agentId) : undefined,
      ),
    )
    .returning({ approvalId: appShareRequests.approvalId });
  const ids = closed.flatMap((r) => (r.approvalId ? [r.approvalId] : []));
  if (ids.length) await ctx.approvals.closeGone(tx, { ids });
}

/** Only its owner deletes it. */
export async function deleteApp(tx: Tx, ctx: Apps, actor: AppActor, appId: string) {
  await withdraw(tx, ctx, appId, "all");
  await archiveApp(tx, ctx, actor, appId, true);
}

async function askCompany(tx: Tx, ctx: Apps, actor: AppActor, appId: string, role: "view" | "use") {
  const asked = await openCompanyRequest(tx, appId);
  if (asked?.live && asked.role === role) return;
  if (asked) await withdraw(tx, ctx, appId);
  const [request] = await tx
    .insert(appShareRequests)
    .values({
      organizationId: actor.organizationId,
      appId,
      requestedBy: actor.userId,
      targetKind: "organization",
      targetId: actor.organizationId,
      role,
    })
    .returning({ id: appShareRequests.id });
  await ctx.approvals.request(tx, {
    kind: APP_COMPANY_KIND,
    resourceId: request!.id,
    requestedByAgentId: null,
    requestedForUserId: actor.userId,
    eventId: null,
    linked: async (current, { id }) => {
      await current
        .update(appShareRequests)
        .set({ approvalId: id })
        .where(eq(appShareRequests.id, request!.id));
    },
  });
}

/** One row per target. Another right is another row, because the database never changes one. */
export async function writeShare(
  tx: Tx,
  ctx: Apps,
  actor: AppActor,
  appId: string,
  row: { targetKind: Kind; targetId: string; role: AppShareInput["role"] },
) {
  const { targetKind, targetId, role } = row;
  await tx
    .delete(appShares)
    .where(
      and(eq(appShares.appId, appId), eq(appShares.targetKind, targetKind), eq(appShares.targetId, targetId)),
    );
  await tx.insert(appShares).values({
    organizationId: actor.organizationId,
    appId,
    targetKind,
    targetId,
    role,
    grantedBy: actor.userId,
  });
  await ctx.core.audit.record(tx, {
    action: "app.shared",
    resourceType: "app",
    resourceId: appId,
    ...auditActor(actor),
    metadata: { targetKind, targetId, role },
  });
}

/** Gives access. `waiting` when an administrator has to approve the company's part first. */
export async function shareApp(
  tx: Tx,
  ctx: Apps,
  actor: AppActor,
  appId: string,
  wanted: readonly AppShareInput[],
): Promise<{ waiting: boolean }> {
  await assertGrain(tx, ctx, actor, "draft");
  const { app, owner, admin } = await managed(tx, ctx, actor, appId);
  if (!owner) throw ownerOnly();
  // One change of an app's sharing at a time, so its limit holds.
  await tx.select({ id: apps.id }).from(apps).where(eq(apps.id, appId)).for("update");

  const targets = new Map(wanted.map((w) => [`${w.kind} ${w.id ?? ""}`, w]));
  const idsOf = (kind: AppShareInput["kind"]) =>
    [...targets.values()].flatMap((w) => (w.kind === kind && w.id ? [w.id] : []));
  const persons = idsOf("person");
  const members = persons.length
    ? await tx
        .select({ id: orgMembers.userId })
        .from(orgMembers)
        .where(and(inArray(orgMembers.userId, persons), isNull(orgMembers.deactivatedAt)))
    : [];
  if (persons.includes(app.ownerId)) throw invalid(["The app is already theirs."]);
  if (members.length < persons.length) throw invalid(["This person is not in the company any more."]);
  const mine = new Set((await ownTeams(tx, actor.userId)).map((t) => t.id));
  if (idsOf("team").some((id) => !mine.has(id)))
    throw invalid(["You can share it with teams you belong to, or with people one by one."]);

  const given = await tx.select().from(appShares).where(eq(appShares.appId, appId));
  let shares = given.length;
  let waiting = false;
  let changed = false;
  for (const w of targets.values()) {
    const target = targetOf(actor, w);
    const now = given.find((g) => g.targetKind === target.targetKind && g.targetId === target.targetId);
    if (now?.role === w.role) continue;
    if (w.kind === "company" && !admin) {
      await askCompany(tx, ctx, actor, appId, w.role === "view" ? "view" : "use");
      waiting = true;
      continue;
    }
    if (!now && ++shares > APP_LIMITS.shares)
      throw new HttpError(
        409,
        "app_limit",
        `An app is shared with up to ${APP_LIMITS.shares} people and teams. Share it with a team instead.`,
      );
    await writeShare(tx, ctx, actor, appId, { ...target, role: w.role });
    changed = true;
  }
  if (changed) await accessChanged(tx, ctx, appId);
  return { waiting };
}

export async function unshareApp(tx: Tx, ctx: Apps, actor: AppActor, appId: string, from: AppUnshare) {
  await managed(tx, ctx, actor, appId);
  const before = (await peopleOf(tx, appId)).map((p) => p.userId);
  if (from.kind === "company") await withdraw(tx, ctx, appId);
  const target = targetOf(actor, from);
  const gone = await tx
    .delete(appShares)
    .where(
      and(
        eq(appShares.appId, appId),
        eq(appShares.targetKind, target.targetKind),
        eq(appShares.targetId, target.targetId),
      ),
    )
    .returning({ id: appShares.targetId });
  if (!gone.length) return;
  await ctx.core.audit.record(tx, {
    action: "app.unshared",
    resourceType: "app",
    resourceId: appId,
    ...auditActor(actor),
    metadata: target,
  });
  await accessChanged(tx, ctx, appId, before);
}

/** Everybody who has the app, for its owner's choices and for the app itself. */
export async function appPeople(tx: Tx, ctx: Apps, actor: AppActor, appId: string) {
  const [mine] = await tx.select({ role: appRole }).from(apps).where(eq(apps.id, appId));
  // An administrator without the app chooses its next owner from them.
  if (!mine?.role) await managed(tx, ctx, actor, appId);
  const found = await people(
    tx,
    (await peopleOf(tx, appId)).map((p) => p.userId),
  );
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Another owner, from those who have it. An administrator chooses once the owner has left the company. */
export async function transferApp(tx: Tx, ctx: Apps, actor: AppActor, appId: string, to: string) {
  const { app, owner, ownerLeft } = await managed(tx, ctx, actor, appId);
  if (!owner && !ownerLeft) throw ownerOnly();
  if (to === app.ownerId || !(await peopleOf(tx, appId)).some((p) => p.userId === to))
    throw invalid(["Share the app with this person first."]);
  await withdraw(tx, ctx, appId, "all");
  await tx.execute(sql`select app.transfer_app(${appId}::uuid,${to}::uuid)`);
  await ctx.core.audit.record(tx, {
    action: "app.transferred",
    resourceType: "app",
    resourceId: appId,
    ...auditActor(actor),
    metadata: { from: app.ownerId, to },
  });
  await accessChanged(tx, ctx, appId);
}

/** Who may let an app reach the whole company. */
export const administrators = (tx: Tx, ctx: Apps, candidates: readonly string[] | "members" = "members") =>
  ctx.perms.usersAllowed(tx, { candidates, permission: "mini_app.share", resourceFor: orgResource });

/** How many people the company's part reaches, for whoever decides it. */
export async function companySize(tx: Tx) {
  const [all] = await tx.select({ n: count() }).from(orgMembers).where(isNull(orgMembers.deactivatedAt));
  return all?.n ?? 0;
}
