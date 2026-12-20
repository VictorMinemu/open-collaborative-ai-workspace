import { Id, MiniAppDone, MiniAppDraft, MiniAppDraftHistory, MiniAppDraftRequest } from "@ocw/contracts";
import { z } from "zod";
import type { App } from "../../core";
import { type MiniApps, unavailable } from "./context";
import { discardDraft, draftList, inspectDraft, readMiniAppSource, stageMiniAppVersion } from "./drafts";
import { appUser, memberRoute } from "./member-route";

const params = z.strictObject({ id: z.string().max(100) });
const base = "/mini-apps/drafts";
function valid(value: string) {
  if (!Id.safeParse(value).success) throw unavailable();
  return value;
}

export function registerDraftRoutes(app: App, ctx: MiniApps) {
  const { db } = ctx.core;
  app.post(
    base,
    {
      ...memberRoute(ctx, "draft"),
      schema: { tags: ["mini-apps"], body: MiniAppDraftRequest, response: { 200: MiniAppDraft } },
    },
    async (req) => stageMiniAppVersion(ctx, appUser(req), req.body),
  );
  app.get(
    base,
    { ...memberRoute(ctx, "draft"), schema: { tags: ["mini-apps"], response: { 200: MiniAppDraftHistory } } },
    async (req) => {
      const user = appUser(req);
      return { drafts: await db.withTenant(user, (tx) => draftList(tx, ctx, user.userId)) };
    },
  );
  app.get(
    base + "/:id",
    { ...memberRoute(ctx), schema: { tags: ["mini-apps"], params, response: { 200: MiniAppDraft } } },
    async (req) => (await inspectDraft(ctx, appUser(req), valid(req.params.id))).detail,
  );
  app.get(
    base + "/:id/source",
    { ...memberRoute(ctx), schema: { tags: ["mini-apps"], params } },
    async (req, reply) => {
      const dest = req.headers["sec-fetch-dest"];
      if (dest !== undefined && dest !== "empty" && dest !== "document") throw unavailable();
      const text = await readMiniAppSource(ctx, appUser(req), valid(req.params.id));
      return reply
        .headers({
          "content-security-policy": "default-src 'none'; sandbox; frame-ancestors 'none'",
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
          "content-disposition": 'attachment; filename="mini-app-source.txt"',
        })
        .type("text/plain; charset=utf-8")
        .send(text);
    },
  );
  app.post(
    base + "/:id/discard",
    {
      ...memberRoute(ctx, "draft"),
      schema: { tags: ["mini-apps"], params, body: z.strictObject({}), response: { 200: MiniAppDone } },
    },
    async (req) => {
      const user = appUser(req);
      await db.withTenant(user, (tx) => discardDraft(tx, ctx, user.userId, valid(req.params.id)));
      return { ok: true as const };
    },
  );
}
