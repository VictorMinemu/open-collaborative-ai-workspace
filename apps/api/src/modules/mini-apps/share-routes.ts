import { Id, MiniAppAccessCommit, MiniAppAccessRequest, MiniAppAccessView } from "@ocw/contracts";
import { z } from "zod";
import type { App } from "../../core";
import { appFailure, type MiniApps } from "./context";
import { changeAccess, previewAccess } from "./grants";
import { appUser, memberRoute } from "./member-route";
import { registerPublicControls } from "./public-links";

export const appParams = z.strictObject({ appId: Id });

export function registerShareRoutes(app: App, ctx: MiniApps) {
  registerPublicControls(app, ctx);
  const schema = { tags: ["mini-apps"], params: appParams, response: { 200: MiniAppAccessView } };
  app.post(
    "/mini-apps/:appId/access/preview",
    { ...memberRoute(ctx, "share"), schema: { ...schema, body: MiniAppAccessRequest } },
    async (req) => {
      const user = appUser(req);
      const data = await ctx.core.db.withTenant(user, (tx) =>
        previewAccess(tx, ctx, user.userId, req.params.appId, req.body),
      );
      return data.view;
    },
  );
  app.post(
    "/mini-apps/:appId/access",
    { ...memberRoute(ctx, "share"), schema: { ...schema, body: MiniAppAccessCommit } },
    async (req) => {
      const user = appUser(req);
      const { preview, ...request } = req.body;
      try {
        return await ctx.core.db.withTenant(user, (tx) =>
          changeAccess(tx, ctx, user.userId, req.params.appId, request, preview),
        );
      } catch (error) {
        appFailure(error);
      }
    },
  );
}
