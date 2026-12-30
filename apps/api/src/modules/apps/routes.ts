import {
  APP_LIMITS,
  AppCard,
  AppDetail,
  AppDraft,
  AppKey,
  AppList,
  AppListQuery,
  AppOpened,
  AppPeople,
  AppProblemReport,
  AppQuery,
  AppRename,
  type AppRow,
  AppRowCreate,
  AppRowPage,
  AppRowRemove,
  AppRowReply,
  AppRowUpdate,
  AppShares,
  AppSharesPut,
  AppSummary,
  AppSummaryQuery,
  AppTransfer,
  AppUnshare,
  AppVersions,
  Id,
  INSTALLED_WORKSPACE_ORIGIN,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, tenant } from "../../core";
import { appAuthority } from "../mini-apps";
import type { AppActor, Apps } from "./context";
import { filesOf, registerAppFileRoutes } from "./files";
import { frameAddress, registerFrameRoute } from "./frame-route";
import { addRow, getRow, queryRows, removeRow, restoreRow, summarize, updateRow } from "./rows";
import { appPeople, deleteApp, shareApp, sharesOf, transferApp, unshareApp } from "./share";
import {
  appCard,
  archiveApp,
  assertGrain,
  listApps,
  listVersions,
  namedServices,
  type OpenApp,
  openApp,
  people,
  renameApp,
  reportProblem,
  restoreVersion,
  saveApp,
} from "./store";

const appParams = z.object({ appId: Id });
const rowParams = appParams.extend({ rowId: Id });
const Saved = z.object({ appId: Id, versionId: Id, number: z.number() });
const Done = z.object({ ok: z.literal(true) });
const done = { ok: true as const };

export function registerAppRoutes(app: App, ctx: Apps) {
  const { core } = ctx;
  const tags = ["apps"];
  const actorOf = (req: FastifyRequest): AppActor => {
    const { organizationId, userId } = authOf(req);
    return { organizationId, userId, madeBy: "person" };
  };
  /** One transaction as the person who asks. The grain comes first, the app's own rules after it. */
  const as = <T>(req: FastifyRequest, need: "use" | "draft", run: (tx: Tx, actor: AppActor) => Promise<T>) =>
    core.db.withTenant(tenant(req), async (tx) => {
      const actor = actorOf(req);
      await assertGrain(tx, ctx, actor, need);
      markDecided(req);
      return run(tx, actor);
    });
  const within = <T>(
    req: FastifyRequest,
    appId: string,
    run: (tx: Tx, actor: AppActor, open: OpenApp) => Promise<T>,
  ) => as(req, "use", async (tx, actor) => run(tx, actor, await openApp(tx, appId)));

  const reply = async (tx: Tx, open: OpenApp, row: AppRow) => ({
    row,
    files: await filesOf(tx, open.app.id, [row]),
  });

  const paced = (kind: string, max: number) => ({
    config: {
      authz: "user" as const,
      rateLimit: {
        max,
        timeWindow: "1 minute",
        hook: "preHandler" as const,
        keyGenerator: (r: FastifyRequest) =>
          `apps-${kind}:${r.auth?.userId ?? r.ip}:${(r.params as { appId?: string }).appId ?? ""}`,
      },
    },
    onRequest: core.identity.requireUser,
  });
  const read = paced("read", APP_LIMITS.readsPerMinute);
  const write = paced("write", APP_LIMITS.writesPerMinute);
  const save = { ...paced("save", 30), bodyLimit: APP_LIMITS.sourceBytes * 2 + 256 * 1024 };

  app.get(
    "/apps",
    { ...read, schema: { tags, querystring: AppListQuery, response: { 200: AppList } } },
    (req) =>
      as(req, "use", async (tx, actor) => ({
        apps: await listApps(tx, actor, req.query.deleted === "true"),
        canCreate: (await appAuthority(tx, ctx.perms, { userId: actor.userId })).draft,
      })),
  );
  app.post("/apps", { ...save, schema: { tags, body: AppDraft, response: { 200: Saved } } }, (req) =>
    as(req, "draft", (tx, actor) => saveApp(tx, ctx, actor, { draft: req.body })),
  );
  app.get(
    "/apps/:appId",
    { ...read, schema: { tags, params: appParams, response: { 200: AppDetail } } },
    (req) =>
      within(req, req.params.appId, async (tx, actor, open) => {
        const { version } = open;
        return {
          app: await appCard(tx, actor, open.app.id),
          version: {
            id: version.id,
            number: version.number,
            note: version.note,
            author: (await people(tx, [version.authorId])).get(version.authorId) ?? null,
            madeBy: version.madeBy,
            createdAt: version.createdAt,
            current: true,
          },
          collections: open.collections.map(({ key, label }) => ({ key, label })),
          services: await namedServices(tx, open),
        };
      }),
  );
  app.patch(
    "/apps/:appId",
    { ...write, schema: { tags, params: appParams, body: AppRename, response: { 200: AppCard } } },
    (req) =>
      as(req, "draft", async (tx, actor) => {
        await renameApp(tx, ctx, actor, req.params.appId, req.body);
        return appCard(tx, actor, req.params.appId);
      }),
  );
  for (const [path, archived] of [
    ["/apps/:appId/delete", true],
    ["/apps/:appId/undelete", false],
  ] as const)
    app.post(path, { ...write, schema: { tags, params: appParams, response: { 200: Done } } }, (req) =>
      as(req, "use", async (tx, actor) => {
        if (archived) await deleteApp(tx, ctx, actor, req.params.appId);
        else await archiveApp(tx, ctx, actor, req.params.appId, false);
        return done;
      }),
    );

  app.post(
    "/apps/:appId/open",
    { ...read, schema: { tags, params: appParams, response: { 200: AppOpened } } },
    (req, reply) => {
      reply.header("cache-control", "private, no-store");
      return within(req, req.params.appId, async (tx, actor, open) => {
        const me = (await people(tx, [actor.userId])).get(actor.userId)!;
        return {
          url: frameAddress(
            ctx,
            {
              organizationId: actor.organizationId,
              userId: actor.userId,
              sessionId: authOf(req).sessionId,
              installed: req.headers.origin === INSTALLED_WORKSPACE_ORIGIN,
            },
            { appId: open.app.id, versionId: open.version.id },
          ),
          versionId: open.version.id,
          me,
          role: open.role,
          collections: open.collections,
        };
      });
    },
  );
  app.post(
    "/apps/:appId/problems",
    {
      ...paced("problem", 20),
      schema: { tags, params: appParams, body: AppProblemReport, response: { 200: Done } },
    },
    (req) =>
      within(req, req.params.appId, async (tx, _actor, open) => {
        await reportProblem(tx, open.app.id, req.body);
        return done;
      }),
  );
  app.post(
    "/apps/:appId/versions",
    {
      ...save,
      schema: {
        tags,
        params: appParams,
        body: AppDraft.extend({ baseVersionId: Id.optional() }),
        response: { 200: Saved },
      },
    },
    (req) =>
      as(req, "draft", (tx, actor) => {
        const { baseVersionId, ...draft } = req.body;
        return saveApp(tx, ctx, actor, {
          appId: req.params.appId,
          ...(baseVersionId ? { baseVersionId } : {}),
          draft,
        });
      }),
  );
  app.get(
    "/apps/:appId/versions",
    { ...read, schema: { tags, params: appParams, response: { 200: AppVersions } } },
    (req) => as(req, "use", async (tx) => ({ versions: await listVersions(tx, req.params.appId) })),
  );
  app.post(
    "/apps/:appId/versions/:versionId/restore",
    { ...write, schema: { tags, params: appParams.extend({ versionId: Id }), response: { 200: Saved } } },
    (req) =>
      as(req, "draft", async (tx, actor) => ({
        appId: req.params.appId,
        ...(await restoreVersion(tx, ctx, actor, req.params.appId, req.params.versionId)),
      })),
  );

  app.get(
    "/apps/:appId/people",
    { ...read, schema: { tags, params: appParams, response: { 200: AppPeople } } },
    (req) =>
      as(req, "use", async (tx, actor) => ({ people: await appPeople(tx, ctx, actor, req.params.appId) })),
  );
  app.get(
    "/apps/:appId/shares",
    { ...read, schema: { tags, params: appParams, response: { 200: AppShares } } },
    (req) => as(req, "use", (tx, actor) => sharesOf(tx, ctx, actor, req.params.appId)),
  );
  app.post(
    "/apps/:appId/shares",
    { ...write, schema: { tags, params: appParams, body: AppSharesPut, response: { 200: AppShares } } },
    (req) =>
      as(req, "use", async (tx, actor) => {
        await shareApp(tx, ctx, actor, req.params.appId, req.body.shares);
        return sharesOf(tx, ctx, actor, req.params.appId);
      }),
  );
  app.post(
    "/apps/:appId/shares/remove",
    { ...write, schema: { tags, params: appParams, body: AppUnshare, response: { 200: AppShares } } },
    (req) =>
      as(req, "use", async (tx, actor) => {
        await unshareApp(tx, ctx, actor, req.params.appId, req.body);
        return sharesOf(tx, ctx, actor, req.params.appId);
      }),
  );
  app.post(
    "/apps/:appId/transfer",
    { ...write, schema: { tags, params: appParams, body: AppTransfer, response: { 200: Done } } },
    (req) =>
      as(req, "use", async (tx, actor) => {
        await transferApp(tx, ctx, actor, req.params.appId, req.body.userId);
        return done;
      }),
  );

  app.post(
    "/apps/:appId/query",
    { ...read, schema: { tags, params: appParams, body: AppQuery, response: { 200: AppRowPage } } },
    (req) => within(req, req.params.appId, (tx, actor, open) => queryRows(tx, open, actor.userId, req.body)),
  );
  app.post(
    "/apps/:appId/summary",
    { ...read, schema: { tags, params: appParams, body: AppSummaryQuery, response: { 200: AppSummary } } },
    (req) => within(req, req.params.appId, (tx, _actor, open) => summarize(tx, open, req.body)),
  );
  app.get(
    "/apps/:appId/rows/:collection/:rowId",
    {
      ...read,
      schema: { tags, params: rowParams.extend({ collection: AppKey }), response: { 200: AppRowPage } },
    },
    (req) =>
      within(req, req.params.appId, (tx, actor, open) =>
        getRow(tx, open, actor.userId, req.params.collection, req.params.rowId),
      ),
  );
  app.post(
    "/apps/:appId/rows",
    { ...write, schema: { tags, params: appParams, body: AppRowCreate, response: { 200: AppRowReply } } },
    (req) =>
      within(req, req.params.appId, async (tx, actor, open) =>
        reply(tx, open, await addRow(tx, ctx, actor, open, req.body)),
      ),
  );
  app.patch(
    "/apps/:appId/rows/:rowId",
    { ...write, schema: { tags, params: rowParams, body: AppRowUpdate, response: { 200: AppRowReply } } },
    (req) =>
      within(req, req.params.appId, async (tx, actor, open) =>
        reply(tx, open, await updateRow(tx, ctx, actor, open, req.params.rowId, req.body)),
      ),
  );
  for (const [path, run] of [
    ["/apps/:appId/rows/:rowId/remove", removeRow],
    ["/apps/:appId/rows/:rowId/restore", restoreRow],
  ] as const)
    app.post(
      path,
      { ...write, schema: { tags, params: rowParams, body: AppRowRemove, response: { 200: AppRowReply } } },
      (req) =>
        within(req, req.params.appId, async (tx, actor, open) =>
          reply(tx, open, await run(tx, ctx, actor, open, req.params.rowId, req.body.version)),
        ),
    );

  registerAppFileRoutes(app, ctx);
  registerFrameRoute(app, ctx);
}
