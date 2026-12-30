import {
  APP_LIMITS,
  type AppCard,
  type AppCollection,
  AppCollections,
  type AppDraft,
  type AppPerson,
  type AppRole,
  type AppService,
  AppServices,
  type AppVersionInfo,
  canEditApp,
} from "@ocw/contracts";
import {
  appCollections,
  appShares,
  apps,
  appUsage,
  appVersions,
  mcpServers,
  orgMembers,
  type Tx,
  withSavepoint,
} from "@ocw/db";
import { and, desc, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { conflict, forbidden, HttpError } from "../../lib/errors";
import { appAuthority } from "../mini-apps";
import { type AppActor, type Apps, auditActor, invalid, noApp, noRight } from "./context";
import { accessChanged, appChanged } from "./live";
import { pageProblems } from "./page";

const DEFAULT_ICON = "🧩";

export async function assertGrain(tx: Tx, ctx: Apps, actor: AppActor, need: "use" | "draft" = "use") {
  const rights = await appAuthority(tx, ctx.perms, {
    userId: actor.userId,
    ...(actor.agentId ? { agentId: actor.agentId } : {}),
  });
  if (!rights[need]) throw forbidden("Mini apps are turned off for you.", "app_off");
}

export async function people(tx: Tx, ids: Iterable<string>): Promise<Map<string, AppPerson>> {
  const wanted = [...new Set(ids)];
  if (!wanted.length) return new Map();
  const rows = await tx
    .select({ id: orgMembers.userId, name: orgMembers.displayName, avatarUrl: orgMembers.avatarUrl })
    .from(orgMembers)
    .where(inArray(orgMembers.userId, wanted));
  return new Map(rows.map((r) => [r.id, r]));
}

export const appRole = sql<AppRole | null>`app.app_role(${apps.id})`;

/** An open app with the caller's role. Row policies decide again under every later query. */
export async function openApp(tx: Tx, appId: string) {
  const [found] = await tx
    .select({ app: apps, version: appVersions, role: appRole })
    .from(apps)
    .innerJoin(appVersions, eq(appVersions.id, apps.versionId))
    .where(and(eq(apps.id, appId), isNull(apps.archivedAt)));
  if (!found?.role) throw noApp();
  return {
    ...found,
    role: found.role,
    collections: AppCollections.parse(found.version.collections),
    services: AppServices.parse(found.version.services),
  };
}
/**
 * Whether an app's page and its data hold words that are not this person's own. The page writes data, so it counts for
 * both. Ask after reading them: the mark is stored with the words and never taken back, so a later look cannot miss it.
 */
export async function strangers(tx: Tx, appId: string, userId: string) {
  const [app] = await tx.select().from(apps).where(eq(apps.id, appId));
  if (!app) throw noApp();
  const page = app.ownerId !== userId || app.outsideSource;
  return { page, data: page || app.outsideData };
}
/** The connected services of an app by the name the company gave them. */
export async function namedServices(tx: Tx, { services }: { services: AppService[] }) {
  if (!services.length) return [];
  const rows = await tx
    .select({ id: mcpServers.id, name: mcpServers.name })
    .from(mcpServers)
    .where(
      inArray(
        mcpServers.id,
        services.map((s) => s.serverId),
      ),
    );
  const names = new Map(rows.map((r) => [r.id, r.name]));
  return services.map(({ key, serverId }) => ({ key, name: names.get(serverId) ?? key }));
}
/** Everybody who wrote its page. Each version starts from the one before, so all of them count, also after a restore. */
export async function authorsOf(tx: Tx, appId: string) {
  const rows = await tx
    .selectDistinct({ id: appVersions.authorId })
    .from(appVersions)
    .where(eq(appVersions.appId, appId));
  return rows.map((r) => r.id);
}
export type OpenApp = Awaited<ReturnType<typeof openApp>>;

export async function editableApp(tx: Tx, appId: string) {
  const open = await openApp(tx, appId);
  if (!canEditApp(open.role)) throw noRight(open.role);
  return open;
}

export function collectionOf(open: OpenApp, key: string): AppCollection {
  const found = open.collections.find((c) => c.key === key);
  if (!found)
    throw invalid([
      `The collection "${key}" does not exist. This app has: ${open.collections.map((c) => c.key).join(", ") || "none"}.`,
    ]);
  return found;
}

async function cards(
  tx: Tx,
  actor: AppActor,
  { ids, deleted = false }: { ids?: string[]; deleted?: boolean } = {},
): Promise<AppCard[]> {
  const found = await tx
    .select({ app: apps, role: appRole, rows: appUsage.rows, left: orgMembers.deactivatedAt })
    .from(apps)
    .leftJoin(appUsage, eq(appUsage.appId, apps.id))
    .leftJoin(orgMembers, eq(orgMembers.userId, apps.ownerId))
    .where(
      and(
        deleted
          ? and(
              eq(apps.ownerId, actor.userId),
              sql`${apps.archivedAt} > now() - make_interval(days => ${APP_LIMITS.restoreDays})`,
            )
          : isNull(apps.archivedAt),
        ids ? inArray(apps.id, ids) : undefined,
      ),
    )
    .orderBy(desc(apps.updatedAt), apps.id);
  if (!found.length) return [];
  const shares = await tx
    .select({ appId: appShares.appId, kind: appShares.targetKind })
    .from(appShares)
    .where(
      inArray(
        appShares.appId,
        found.map((f) => f.app.id),
      ),
    );
  const names = await people(
    tx,
    found.map((f) => f.app.ownerId),
  );
  return found.map((f) => {
    const kinds = shares.filter((s) => s.appId === f.app.id).map((s) => s.kind);
    return {
      id: f.app.id,
      name: f.app.name,
      icon: f.app.icon,
      // An administrator without a share sees that it exists, not what it holds.
      description: f.role ? f.app.description : "",
      owner: names.get(f.app.ownerId) ?? null,
      role: f.role ?? (f.app.ownerId === actor.userId ? "owner" : null),
      reach: kinds.includes("organization") ? "company" : kinds.length ? "people" : "private",
      rows: f.role ? (f.rows ?? 0) : 0,
      updatedAt: f.app.updatedAt,
      ownerLeft: f.left !== null,
      deletedAt: f.app.archivedAt,
    };
  });
}

export const listApps = (tx: Tx, actor: AppActor, deleted = false) => cards(tx, actor, { deleted });
export async function appCard(tx: Tx, actor: AppActor, id: string) {
  const [card] = await cards(tx, actor, { ids: [id] });
  if (!card) throw noApp();
  return card;
}

/** Declared collections become live, others keep their rows out of sight until a version declares them again. */
async function syncCollections(tx: Tx, appId: string, organizationId: string, collections: AppCollections) {
  const keys = collections.map((c) => c.key);
  await tx
    .update(appCollections)
    .set({ active: false })
    .where(
      and(
        eq(appCollections.appId, appId),
        eq(appCollections.active, true),
        keys.length ? notInArray(appCollections.key, keys) : undefined,
      ),
    );
  for (const { key, sees, changes, adds } of collections) {
    try {
      await trying(tx, (sp) =>
        sp
          .insert(appCollections)
          .values({ organizationId, appId, key, sees, changes, adds })
          .onConflictDoUpdate({
            target: [appCollections.organizationId, appCollections.appId, appCollections.key],
            set: { sees, changes, adds, active: true },
          }),
      );
    } catch (error) {
      if (violated(error) !== "app_private_collection") throw error;
      throw invalid([
        `"${key}" already holds rows written for fewer readers, so it cannot be opened to more people. Declare a new collection instead.`,
      ]);
    }
  }
}

/** Part of a transaction that may fail and leave the rest standing. */
export const trying = <T>(tx: Tx, write: (sp: Tx) => Promise<T>) => withSavepoint(tx, write, () => true);

/** The named database limit an error came from, through drizzle's wrapper. */
export function violated(error: unknown): string | null {
  for (let e = error; e instanceof Error; e = e.cause) {
    const { code, constraint } = e as { code?: unknown; constraint?: unknown };
    if (code === "23514" && typeof constraint === "string") return constraint;
  }
  return null;
}

export type SaveApp = {
  /** Absent: a new app. */
  appId?: string;
  /** The version the change was made on; saving over a newer one is refused. */
  baseVersionId?: string;
  draft: AppDraft;
};

/** Save a page as the app's new current version. Nothing is stored when it could not run. */
export async function saveApp(tx: Tx, ctx: Apps, actor: AppActor, { appId, baseVersionId, draft }: SaveApp) {
  await assertGrain(tx, ctx, actor, "draft");
  const before = appId ? await editableApp(tx, appId) : null;
  if (before && baseVersionId && before.version.id !== baseVersionId)
    throw conflict("Somebody changed this app meanwhile. Read it again first.", "app_changed");
  const problems = pageProblems(draft.html, draft.collections);
  if (problems.length) throw invalid(problems);
  let services = before?.services ?? [];
  if (draft.services?.length) {
    if (!ctx.services) throw new Error("the services of apps are not wired");
    services = await ctx.services.resolve(tx, actor, draft.services, services);
  } else if (draft.services) services = [];
  const { organizationId } = actor;
  let id: string;
  if (appId) id = appId;
  else {
    try {
      const [made] = await trying(tx, (sp) =>
        sp
          .insert(apps)
          .values({
            organizationId,
            ownerId: actor.userId,
            name: draft.name,
            icon: draft.icon ?? DEFAULT_ICON,
            description: draft.description,
          })
          .returning({ id: apps.id }),
      );
      id = made!.id;
    } catch (error) {
      if (violated(error) !== "app_limit_apps") throw error;
      throw new HttpError(409, "app_limit", "Your company has reached 1,000 mini apps. Delete one first.");
    }
  }
  const version = await addVersion(tx, actor, id, {
    source: draft.html,
    collections: draft.collections,
    services,
    note: draft.note,
  });
  await tx
    .update(apps)
    .set({
      name: draft.name,
      ...(draft.icon ? { icon: draft.icon } : {}),
      description: draft.description,
      versionId: version.id,
      problems: [],
      ...(actor.outside ? { outsideSource: true } : {}),
      updatedAt: sql`now()`,
    })
    .where(eq(apps.id, id));
  await ctx.core.audit.record(tx, {
    action: appId ? "app.saved" : "app.created",
    resourceType: "app",
    resourceId: id,
    ...auditActor(actor),
    metadata: { versionId: version.id, number: version.number, madeBy: actor.madeBy },
  });
  appChanged(tx, ctx, id);
  return { appId: id, versionId: version.id, number: version.number, created: !appId };
}

async function addVersion(
  tx: Tx,
  actor: AppActor,
  appId: string,
  v: { source: string; collections: AppCollections; services: AppService[]; note: string },
) {
  await syncCollections(tx, appId, actor.organizationId, v.collections);
  const [row] = await tx
    .insert(appVersions)
    .values({
      organizationId: actor.organizationId,
      appId,
      // The database numbers it.
      number: 1,
      authorId: actor.userId,
      madeBy: actor.madeBy,
      ...v,
    })
    .returning({ id: appVersions.id, number: appVersions.number });
  return row!;
}

export async function listVersions(tx: Tx, appId: string): Promise<AppVersionInfo[]> {
  const { version } = await editableApp(tx, appId);
  const rows = await tx
    .select({
      id: appVersions.id,
      number: appVersions.number,
      note: appVersions.note,
      authorId: appVersions.authorId,
      madeBy: appVersions.madeBy,
      createdAt: appVersions.createdAt,
    })
    .from(appVersions)
    .where(eq(appVersions.appId, appId))
    .orderBy(desc(appVersions.number));
  const names = await people(
    tx,
    rows.map((r) => r.authorId),
  );
  return rows.map(({ authorId, ...r }) => ({
    ...r,
    author: names.get(authorId) ?? null,
    current: r.id === version.id,
  }));
}

/** Going back makes a new version from an old one, so nothing in between is lost. */
export async function restoreVersion(tx: Tx, ctx: Apps, actor: AppActor, appId: string, versionId: string) {
  await assertGrain(tx, ctx, actor, "draft");
  const open = await editableApp(tx, appId);
  const [old] = await tx
    .select()
    .from(appVersions)
    .where(and(eq(appVersions.appId, appId), eq(appVersions.id, versionId)));
  if (!old) throw noApp();
  if (old.id === open.version.id) return { versionId: old.id, number: old.number };
  const version = await addVersion(tx, actor, appId, {
    source: old.source,
    collections: AppCollections.parse(old.collections),
    services: AppServices.parse(old.services),
    note: `Back to version ${old.number}`,
  });
  await tx
    .update(apps)
    .set({ versionId: version.id, problems: [], updatedAt: sql`now()` })
    .where(eq(apps.id, appId));
  await ctx.core.audit.record(tx, {
    action: "app.version_restored",
    resourceType: "app",
    resourceId: appId,
    ...auditActor(actor),
    metadata: { versionId: version.id, from: old.id },
  });
  appChanged(tx, ctx, appId);
  return { versionId: version.id, number: version.number };
}

export async function renameApp(
  tx: Tx,
  ctx: Apps,
  actor: AppActor,
  appId: string,
  change: { name?: string | undefined; icon?: string | undefined; description?: string | undefined },
) {
  await editableApp(tx, appId);
  await tx
    .update(apps)
    .set({ ...change, updatedAt: sql`now()` })
    .where(eq(apps.id, appId));
  await ctx.core.audit.record(tx, {
    action: "app.renamed",
    resourceType: "app",
    resourceId: appId,
    ...auditActor(actor),
    metadata: { fields: Object.keys(change) },
  });
  appChanged(tx, ctx, appId);
}

/** Out of everybody's list for 30 days, then gone. Only its owner deletes it or brings it back. */
export async function archiveApp(tx: Tx, ctx: Apps, actor: AppActor, appId: string, archived: boolean) {
  const [row] = await tx
    .update(apps)
    .set({ archivedAt: archived ? sql`now()` : null, updatedAt: sql`now()` })
    .where(
      and(
        eq(apps.id, appId),
        eq(apps.ownerId, actor.userId),
        archived
          ? undefined
          : sql`${apps.archivedAt} > now() - make_interval(days => ${APP_LIMITS.restoreDays})`,
      ),
    )
    .returning({ id: apps.id });
  if (!row) throw noApp();
  await ctx.core.audit.record(tx, {
    action: archived ? "app.deleted" : "app.undeleted",
    resourceType: "app",
    resourceId: appId,
    ...auditActor(actor),
  });
  await accessChanged(tx, ctx, appId);
}

/** What went wrong while the page ran, for whoever changes it next. */
export async function reportProblem(
  tx: Tx,
  appId: string,
  report: { versionId: string; message: string; line?: number | undefined },
) {
  await tx.execute(
    sql`select app.report_app_problem(${appId}::uuid,${report.versionId}::uuid,${report.message},${report.line ?? null}::int)`,
  );
}
