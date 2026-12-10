import {
  IdParams,
  Notice,
  NoticeClearAllResult,
  NoticeCount,
  NoticeKind,
  NoticeList,
  NoticeMuteRequest,
  NoticePreferences,
  NoticePreferencesUpdate,
  NoticeStateUpdate,
  NoticeTab,
} from "@ocw/contracts";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, type Core, tenant } from "../../core";
import {
  clearAll,
  countUnseen,
  getNotice,
  getPreferences,
  listNotices,
  muteKind,
  unmuteKind,
  updatePreferences,
  updateState,
} from "./service";

/** `GET /me/notices`: a tab (Open by default) and the opaque cursor of the previous page. */
const NoticeListQuery = z.strictObject({
  tab: NoticeTab.default("open"),
  cursor: z.string().min(1).max(200).optional(),
});

/** `DELETE /me/notice-mutes/:kind`: any kind parses (an unknown one is 400); the service answers 409 for the others. */
const NoticeKindParams = z.strictObject({ kind: NoticeKind });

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

  // Preferences (D-08, D-32): the digest's on/off and time, the muted kinds and the zone the digest runs in.
  app.get(
    "/me/notice-preferences",
    { ...user, schema: { tags, response: { 200: NoticePreferences } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), async (tx) => {
        markDecided(req);
        return getPreferences(tx, authOf(req).userId);
      });
    },
  );

  app.put(
    "/me/notice-preferences",
    { ...user, schema: { tags, body: NoticePreferencesUpdate, response: { 200: NoticePreferences } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), async (tx) => {
        markDecided(req);
        return updatePreferences(tx, core, authOf(req).userId, req.body);
      });
    },
  );

  // Mute this kind (D-07): per person × kind; 409 `notice_kind_not_mutable` for reminders, security kinds, the summary.
  app.post("/me/notice-mutes", { ...user, schema: { tags, body: NoticeMuteRequest } }, async (req, reply) => {
    await core.db.withTenant(tenant(req), async (tx) => {
      markDecided(req);
      await muteKind(tx, core, authOf(req).userId, req.body.kind);
    });
    return reply.code(204).send();
  });

  app.delete(
    "/me/notice-mutes/:kind",
    { ...user, schema: { tags, params: NoticeKindParams } },
    async (req, reply) => {
      await core.db.withTenant(tenant(req), async (tx) => {
        markDecided(req);
        await unmuteKind(tx, core, authOf(req).userId, req.params.kind);
      });
      return reply.code(204).send();
    },
  );
}
