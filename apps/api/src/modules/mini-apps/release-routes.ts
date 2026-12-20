import {
  miniAppLimits as limits,
  MiniAppDetails,
  MiniAppDone,
  MiniAppHistory,
  MiniAppIndex,
  type MiniAppScope,
  MiniAppSummary,
  MiniAppUnpublish,
} from "@ocw/contracts";
import { miniAppGrants, miniAppHeads, miniAppReleases, miniApps, miniAppVersions, type Tx } from "@ocw/db";
import { desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { App } from "../../core";
import { activeActor, lockApp, releaseAt, resolveMiniAppAccess, sameScope } from "./access";
import { appAudit, appFailure, type MiniApps, stale, unavailable } from "./context";
import { appGrants } from "./grant-data";
import { declaredRights } from "./grants";
import { lockIssuance } from "./invalidations";
import { invalidateAppAuthority } from "./lifecycle";
import { appUser, memberRoute } from "./member-route";
import { publicManagement } from "./public-links";
import { appParams } from "./share-routes";

const tags = ["mini-apps"];
const path = "/mini-apps/:appId";
const filters = z.strictObject({ q: z.string().trim().max(120).optional() });

/** A single metadata query. Deliberately avoid the source object, view, values, and a query per app. */
export async function listMiniApps(tx: Tx, ctx: MiniApps, userId: string, filter = "") {
  const auth = await activeActor(tx, ctx, { userId });
  const { targetKind, targetId } = miniAppGrants;
  const items = await tx
    .select({
      active: miniAppHeads.active,
      appId: miniApps.id,
      releaseId: miniAppHeads.releaseId,
      generation: miniAppHeads.generation,
      audienceRevision: miniApps.audienceRevision,
      digest: miniAppVersions.digest,
      title: sql<string>`${miniAppVersions.manifest}->>'title'`,
      kind: sql<string>`${miniAppVersions.manifest}->>'kind'`,
      audience: sql<string | null>`(select min(${targetKind}) from ${miniAppGrants} where
        ${miniAppGrants.appId}=${miniApps.id} and app.mini_app_target(${targetKind},${targetId}))`,
    })
    .from(miniApps)
    .innerJoin(miniAppHeads, eq(miniAppHeads.appId, miniApps.id))
    .innerJoin(miniAppReleases, eq(miniAppReleases.id, miniAppHeads.releaseId))
    .innerJoin(miniAppVersions, eq(miniAppVersions.id, miniAppReleases.versionId))
    .where(auth.publish ? undefined : eq(miniAppHeads.active, true))
    .orderBy(desc(miniAppReleases.createdAt), miniApps.id)
    .limit(limits.appsPerOrg);
  const canManage = auth.publish || auth.share;
  const query = filter.toLocaleLowerCase("en");
  const apps = items.flatMap(
    ({ active, appId, releaseId, generation, digest, kind, title, audience, audienceRevision }) => {
      if ((!audience && !canManage) || !title.toLocaleLowerCase("en").includes(query)) return [];
      return [
        MiniAppSummary.parse({
          scope: { appId, releaseId, generation, digest },
          active,
          audience: active ? (audience ?? "management") : "management",
          number: generation,
          title,
          kind,
          audienceRevision,
          canShare: auth.share,
          canPublish: auth.publish,
        }),
      ];
    },
  );
  return MiniAppIndex.parse({ apps, canDraft: auth.draft, canManage });
}

export async function miniAppDetails(tx: Tx, ctx: MiniApps, userId: string, appId: string) {
  const auth = await activeActor(tx, ctx, { userId });
  const current = await releaseAt(tx, appId);
  if (!current) throw unavailable();
  const { scope, app, release, compiled, active } = current;
  const mine = active ? await appGrants(tx, appId) : [];
  if (!mine.length && !auth.publish && !auth.share) throw unavailable();
  const live = mine.length ? await resolveMiniAppAccess(tx, ctx, { userId }, scope) : null;
  const { kind, title } = compiled.manifest;
  const audience = mine.map((g) => g.target.kind).sort()[0] ?? "management";
  const summary = {
    scope,
    title,
    kind,
    active,
    audience,
    number: scope.generation,
    canPublish: auth.publish,
    canShare: auth.share,
    audienceRevision: app.audienceRevision,
  };
  const grants = auth.share ? (await appGrants(tx, appId, true)).map(({ grantId: _, ...g }) => g) : undefined;
  const collections = auth.share
    ? compiled.manifest.collections.map(declaredRights)
    : [...(live?.collections.values() ?? [])].map(declaredRights);
  const publicAccess =
    auth.share && auth.publish ? await publicManagement(tx, ctx, current, userId, live) : undefined;
  return MiniAppDetails.parse({
    summary,
    ...(publicAccess ? { publicAccess } : {}),
    versionId: release.versionId,
    publishedAt: new Date(release.createdAt).toISOString(),
    active,
    canOpen: !!live,
    collections,
    exportable: [...(live?.collections.values() ?? [])]
      .filter((c) => c.operations.includes("export"))
      .map(({ id, alias }) => ({ id, alias })),
    ...(grants ? { grants } : {}),
  });
}

export async function releaseHistory(tx: Tx, ctx: MiniApps, userId: string, appId: string) {
  const rights = await activeActor(tx, ctx, { userId });
  if (!rights.publish) throw unavailable();
  const current = await releaseAt(tx, appId);
  if (!current) throw unavailable();
  const rows = await tx
    .select({ release: miniAppReleases, digest: miniAppVersions.digest })
    .from(miniAppReleases)
    .innerJoin(miniAppVersions, eq(miniAppVersions.id, miniAppReleases.versionId))
    .where(eq(miniAppReleases.appId, appId))
    .orderBy(desc(miniAppReleases.generation))
    .limit(limits.versions);
  return MiniAppHistory.parse({
    releases: rows.map(({ release: r, digest }) => ({
      versionId: r.versionId,
      scope: { appId, releaseId: r.id, generation: r.generation, digest },
      number: r.generation,
      publishedAt: new Date(r.createdAt).toISOString(),
      active: current.active && current.release.id === r.id,
      recoverable: !current.active || r.generation < current.release.generation,
    })),
  });
}

async function unpublish(tx: Tx, ctx: MiniApps, userId: string, appId: string, scope: MiniAppScope) {
  await lockIssuance(tx);
  await lockApp(tx, appId);
  await activeActor(tx, ctx, { userId }, "publish");
  const current = await releaseAt(tx, appId);
  if (!current || scope.appId !== appId) throw unavailable();
  if (!current.active || !sameScope(current.scope, scope)) throw stale();
  const { rows } = await tx.execute<{ retired: boolean }>(sql`
    select app.unpublish_mini_app(${appId}::uuid,${scope.releaseId}::uuid,${scope.generation}) as retired
  `);
  if (!rows[0]?.retired) throw stale();
  await invalidateAppAuthority(tx, ctx, { appId });
  await appAudit(tx, ctx, { userId }, "unpublished", appId, { releaseId: scope.releaseId });
  return { ok: true as const };
}

export function registerMiniAppReleaseRoutes(app: App, ctx: MiniApps) {
  const { db } = ctx.core;
  app.get(
    "/mini-apps",
    { ...memberRoute(ctx), schema: { tags, querystring: filters, response: { 200: MiniAppIndex } } },
    async (req) => {
      const user = appUser(req);
      return db.withTenant(user, (tx) => listMiniApps(tx, ctx, user.userId, req.query.q));
    },
  );
  app.get(
    path,
    { ...memberRoute(ctx), schema: { tags, params: appParams, response: { 200: MiniAppDetails } } },
    async (req) => {
      const user = appUser(req);
      return db.withTenant(user, (tx) => miniAppDetails(tx, ctx, user.userId, req.params.appId));
    },
  );
  app.get(
    path + "/releases",
    { ...memberRoute(ctx), schema: { tags, params: appParams, response: { 200: MiniAppHistory } } },
    async (req) => {
      const user = appUser(req);
      return db.withTenant(user, (tx) => releaseHistory(tx, ctx, user.userId, req.params.appId));
    },
  );
  app.post(
    path + "/unpublish",
    {
      ...memberRoute(ctx, "publish"),
      schema: { tags, params: appParams, body: MiniAppUnpublish, response: { 200: MiniAppDone } },
    },
    async (req) => {
      const user = appUser(req);
      try {
        return await db.withTenant(user, (tx) =>
          unpublish(tx, ctx, user.userId, req.params.appId, req.body.scope),
        );
      } catch (error) {
        appFailure(error);
      }
    },
  );
}
