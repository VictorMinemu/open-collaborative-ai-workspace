import {
  InstallSkillPackResponse,
  RequireSkillPackRequest,
  RequireSkillPackResponse,
  SkillPackDetailResponse,
  SkillPackListQuery,
  SkillPackListResponse,
  UninstallSkillPackRequest,
  UninstallSkillPackResponse,
} from "@ocw/contracts";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, tenant } from "../../core";
import type { SkillsCtx } from "./index";
import { getPack, installPackFor, listPacks, requirePack, uninstallPackFor } from "./packs";

/** The pack id stays a loose string here: anything that is not a known pack is the one 404 (`packs.ts`), never a 400. */
const PackParams = z.object({ packId: z.string().max(100) });

/**
 * Phase 07.45-08 (D-18, D-19, D-21): the built-in pack routes. Like every Skills person route: a signed-in member's
 * (`authz: "user"`), behind the module grain `skill.use` (module access can deny it), `no-store`, one tenant
 * transaction as the viewer. What she reads is decided by `app.skill_access` (`packs.ts` through `readableSkills`); the
 * acts go through the per-skill install, uninstall and rule paths.
 *
 * - `GET /skills/packs?q=` → `SkillPackListResponse`;
 * - `GET /skills/packs/:packId` → `SkillPackDetailResponse`;
 * - `POST /skills/packs/:packId/install` → `InstallSkillPackResponse`;
 * - `DELETE /skills/packs/:packId/install` (`{ skillIds? }`) → `UninstallSkillPackResponse`;
 * - `POST /skills/packs/:packId/require` (`{ target }`) → `RequireSkillPackResponse` (D-19: `skill.enforce` decided by the
 *   resolver on the target for every pack skill, inside `requireSkill`; all or nothing in this one transaction).
 */
export function registerSkillPackRoutes(app: App, ctx: SkillsCtx): void {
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

  app.get(
    "/skills/packs",
    {
      ...member,
      schema: { tags, querystring: SkillPackListQuery, response: { 200: SkillPackListResponse } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const viewer = viewerOf(req);
      return core.db.withTenant(viewer, (tx) => listPacks(tx, perms, viewer.userId, req.query.q));
    },
  );

  app.get(
    "/skills/packs/:packId",
    { ...member, schema: { tags, params: PackParams, response: { 200: SkillPackDetailResponse } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const viewer = viewerOf(req);
      return core.db.withTenant(viewer, (tx) =>
        getPack(tx, perms, req, { viewerId: viewer.userId, packId: req.params.packId }),
      );
    },
  );

  app.post(
    "/skills/packs/:packId/install",
    {
      ...member,
      logLevel: "info",
      schema: { tags, params: PackParams, response: { 200: InstallSkillPackResponse } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const viewer = viewerOf(req);
      return core.db.withTenant(viewer, (tx) =>
        installPackFor(tx, core, { viewerId: viewer.userId, packId: req.params.packId }),
      );
    },
  );

  app.delete(
    "/skills/packs/:packId/install",
    {
      ...member,
      logLevel: "info",
      schema: {
        tags,
        params: PackParams,
        // No body (or an empty one) arrives as null: uninstall every pack skill.
        body: UninstallSkillPackRequest.nullish(),
        response: { 200: UninstallSkillPackResponse },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const viewer = viewerOf(req);
      return core.db.withTenant(viewer, (tx) =>
        uninstallPackFor(tx, core, {
          viewerId: viewer.userId,
          packId: req.params.packId,
          skillIds: req.body?.skillIds,
        }),
      );
    },
  );

  app.post(
    "/skills/packs/:packId/require",
    {
      ...member,
      logLevel: "info",
      schema: {
        tags,
        params: PackParams,
        body: RequireSkillPackRequest,
        response: { 200: RequireSkillPackResponse },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), (tx) =>
        requirePack({ core, perms }, req, tx, {
          packId: req.params.packId,
          actorUserId: authOf(req).userId,
          target: req.body.target,
        }),
      );
    },
  );
}
