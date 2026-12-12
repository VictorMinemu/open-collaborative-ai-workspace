import {
  BuiltinSkillView,
  SkillDetailView,
  SkillDiffView,
  SkillFileContentView,
  SkillFileTreeView,
  SkillListQuery,
  SkillListResponse,
  SkillVersionView,
} from "@ocw/contracts";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, tenant } from "../../core";
import { type SkillsCtx, systemSkills } from "./index";
import { listSkills } from "./lists";
import {
  builtinSkillDetail,
  skillDetail,
  skillDiff,
  skillFileContent,
  skillFileTree,
  skillVersions,
} from "./skill-detail";

/** Path parameters stay loose strings: a malformed id, seq or path is the one 404 (skill-detail.ts), never a 400. */
const IdParams = z.object({ id: z.string().max(100) });
const SeqParams = z.object({ id: z.string().max(100), seq: z.string().max(20) });
const FileParams = z.object({ id: z.string().max(100), seq: z.string().max(20), "*": z.string().max(1024) });
const SeqQuery = z.coerce.number().int().min(1).max(1_000_000_000);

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

  // GET /api/v1/skills/builtin/:name (D-62): a listed built-in skill; an internal or unknown name is the one 404.
  app.get(
    "/skills/builtin/:name",
    {
      ...member,
      schema: { tags, params: z.object({ name: z.string().max(100) }), response: { 200: BuiltinSkillView } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      markDecided(req);
      return builtinSkillDetail(await systemSkills(), req.params.name);
    },
  );

  // GET /api/v1/skills/:id?v= (R4): the page of the running version, or of version `v`.
  app.get(
    "/skills/:id",
    {
      ...member,
      schema: {
        tags,
        params: IdParams,
        querystring: z.strictObject({ v: SeqQuery.optional() }),
        response: { 200: SkillDetailView },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const viewer = viewerOf(req);
      return core.db.withTenant(viewer, (tx) =>
        skillDetail(tx, perms, {
          viewerId: viewer.userId,
          skillId: req.params.id,
          ...(req.query.v !== undefined ? { seq: req.query.v } : {}),
        }),
      );
    },
  );

  // GET /api/v1/skills/:id/versions (§ 2.6)
  app.get(
    "/skills/:id/versions",
    { ...member, schema: { tags, params: IdParams, response: { 200: z.array(SkillVersionView) } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const viewer = viewerOf(req);
      return core.db.withTenant(viewer, (tx) =>
        skillVersions(tx, perms, { viewerId: viewer.userId, skillId: req.params.id }),
      );
    },
  );

  // GET /api/v1/skills/:id/versions/:seq/files (§ 2.4); `:seq` is a positive integer or `working`.
  app.get(
    "/skills/:id/versions/:seq/files",
    { ...member, schema: { tags, params: SeqParams, response: { 200: SkillFileTreeView } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const viewer = viewerOf(req);
      return core.db.withTenant(viewer, (tx) =>
        skillFileTree(tx, perms, { viewerId: viewer.userId, skillId: req.params.id, seq: req.params.seq }),
      );
    },
  );

  // GET /api/v1/skills/:id/versions/:seq/files/*?offset= (§ 2.5); the tail is a contracts `SkillPath`.
  app.get(
    "/skills/:id/versions/:seq/files/*",
    {
      ...member,
      schema: {
        tags,
        params: FileParams,
        querystring: z.strictObject({ offset: z.coerce.number().int().min(0).max(1_000_000_000).optional() }),
        response: { 200: SkillFileContentView },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const viewer = viewerOf(req);
      return core.db.withTenant(viewer, (tx) =>
        skillFileContent(
          tx,
          { perms, storage: ctx.storage },
          {
            viewerId: viewer.userId,
            skillId: req.params.id,
            seq: req.params.seq,
            path: req.params["*"],
            ...(req.query.offset !== undefined ? { offset: req.query.offset } : {}),
          },
        ),
      );
    },
  );

  // GET /api/v1/skills/:id/diff?from=&to= (§ 2.6)
  app.get(
    "/skills/:id/diff",
    {
      ...member,
      schema: {
        tags,
        params: IdParams,
        querystring: z.strictObject({ from: SeqQuery, to: SeqQuery }),
        response: { 200: SkillDiffView },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const viewer = viewerOf(req);
      return core.db.withTenant(viewer, (tx) =>
        skillDiff(tx, {
          viewerId: viewer.userId,
          skillId: req.params.id,
          from: req.query.from,
          to: req.query.to,
        }),
      );
    },
  );
}
