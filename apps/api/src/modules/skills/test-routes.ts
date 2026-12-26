import { z } from "zod";
import type { App } from "../../core";
import { authOf } from "../../core";
import { handleCatalogSync } from "./catalog-sync";
import type { SkillsCtx } from "./index";

/**
 * TEST-ONLY (Phase 07.45-03, D-10): `POST /test/skills/catalog-sync` runs the built-in catalog sync for the caller's
 * own organization now, so the e2e suite (workers off) sees the catalog without waiting for a job. Mounted only when
 * `OCW_TEST_ROUTES` is on and `NODE_ENV` is `test` or `development`; never in production. Still decided: any signed-in
 * member of the organization (`org.read`). Answers only whether anything changed (no names, no counts of skills).
 */
export function registerSkillTestRoutes(app: App, ctx: SkillsCtx): void {
  const { env } = ctx.core;
  if (env.OCW_TEST_ROUTES !== "on" || !["test", "development"].includes(env.NODE_ENV)) return;
  app.post(
    "/test/skills/catalog-sync",
    {
      config: { authz: "user" },
      onRequest: ctx.core.identity.requireUser,
      preHandler: ctx.perms.requirePermission("org.read"),
      schema: {
        hide: true,
        tags: ["test"],
        body: z.strictObject({}).optional(),
        response: { 200: z.strictObject({ changed: z.boolean() }) },
      },
    },
    async (req) => {
      // The sync is the system's own act in a user-less transaction of the caller's organization (D-37).
      const { organizationId } = authOf(req);
      const counts = await handleCatalogSync(ctx, { organizationId });
      return { changed: Object.values(counts).some((n) => n > 0) };
    },
  );
}
