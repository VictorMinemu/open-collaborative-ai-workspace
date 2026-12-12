import { SkillListQuery, SkillListResponse } from "@ocw/contracts";
import type { FastifyRequest } from "fastify";
import { markDecided } from "../../authz";
import { type App, authOf, tenant } from "../../core";
import { type SkillsCtx, systemSkills } from "./index";
import { listSkills } from "./lists";

/**
 * The store's person routes [07.27-11, -27] (D-15 … D-17; outline § 3.3; UI-SPEC R3, R4): the Skills lists, a skill's
 * detail, versions, files and diff, the built-in page, Install / Uninstall / channel / pin; then (07.27-27) rollback,
 * archive, restore, delete, Mark as reviewed, usage, access and export, added below as further routes.
 *
 * Every route is a signed-in member's (`authz: "user"`), behind the module grain `skill.use` (a unit's or person's
 * module access can deny it, D-10), answers `no-store`, and runs in one tenant transaction as the viewer: what she may
 * read is decided by `app.skill_access` in SQL (lists.ts, skill-detail.ts), and every unreadable cause answers the same
 * 404 `skill_not_found`. Skill names, titles and text are data in the JSON answer only, never in a log or audit line.
 */
export function registerSkillStoreRoutes(app: App, ctx: SkillsCtx): void {
  const { core, perms } = ctx;
  const tags = ["skills"];
  const member = {
    config: { authz: "user" as const },
    preHandler: [core.identity.requireUser, perms.requirePermission("skill.use")],
  };
  const viewerOf = (req: FastifyRequest) => {
    markDecided(req);
    return { ...tenant(req), userId: authOf(req).userId };
  };

  // GET /api/v1/skills?tab=&q=&cursor= (R3, D-15)
  app.get(
    "/skills",
    { ...member, schema: { tags, querystring: SkillListQuery, response: { 200: SkillListResponse } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const viewer = viewerOf(req);
      const system = await systemSkills();
      return core.db.withTenant(viewer, (tx) =>
        listSkills(
          tx,
          { perms, system },
          { viewerId: viewer.userId, tab: req.query.tab, q: req.query.q, cursor: req.query.cursor },
        ),
      );
    },
  );
}
