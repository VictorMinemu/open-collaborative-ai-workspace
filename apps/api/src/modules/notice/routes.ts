import {
  IdParams,
  Notice,
  NoticeClearAllResult,
  NoticeCount,
  NoticeList,
  NoticeStateUpdate,
  NoticeTab,
} from "@ocw/contracts";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, type Core, tenant } from "../../core";
import { clearAll, countUnseen, getNotice, listNotices, updateState } from "./service";

/** `GET /me/notices`: a tab (Open by default) and the opaque cursor of the previous page. */
const NoticeListQuery = z.strictObject({
  tab: NoticeTab.default("open"),
  cursor: z.string().min(1).max(200).optional(),
});

/**
 * Phase 07.24 (D-05, D-07, D-09; UI-SPEC R6): the person's own notices, `/me/*` routes for a signed-in member only (bots
 * and devices never reach them). Each runs in the caller's tenant transaction and reads only the caller's rows: there
 * is nothing to decide beyond being signed in to the organization (`markDecided`), like the notification preferences.
 * Reads are `no-store`: a notice is private to its owner.
 */
export function registerNoticeRoutes(app: App, core: Core): void {
  const tags = ["notices"];
  const user = { config: { authz: "user" as const }, onRequest: core.identity.requireUser };

  app.get(
    "/me/notices",
    { ...user, schema: { tags, querystring: NoticeListQuery, response: { 200: NoticeList } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), async (tx) => {
        markDecided(req);
        return listNotices(tx, authOf(req).userId, { tab: req.query.tab, cursor: req.query.cursor });
      });
    },
  );

  app.get(
    "/me/notices/count",
    { ...user, schema: { tags, response: { 200: NoticeCount } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), async (tx) => {
        markDecided(req);
        return countUnseen(tx, authOf(req).userId);
      });
    },
  );

  app.get(
    "/me/notices/:id",
    { ...user, schema: { tags, params: IdParams, response: { 200: Notice } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), async (tx) => {
        markDecided(req);
        return getNotice(tx, authOf(req).userId, req.params.id);
      });
    },
  );

  // Clear all (D-07): the caller's open and seen notices to Done, in one step; audited with the count (D-09).
  app.post(
    "/me/notices/clear-all",
    { ...user, schema: { tags, response: { 200: NoticeClearAllResult } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        markDecided(req);
        return clearAll(tx, core, authOf(req).userId);
      }),
  );

  app.patch(
    "/me/notices/:id",
    { ...user, schema: { tags, params: IdParams, body: NoticeStateUpdate, response: { 200: Notice } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        markDecided(req);
        return updateState(tx, core, authOf(req).userId, req.params.id, req.body);
      }),
  );
}
