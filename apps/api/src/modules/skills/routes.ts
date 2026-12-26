import {
  BuiltinSkillView,
  EventTypes,
  ExportSkillsRequest,
  InstallSkillRequest,
  Ok,
  PatchInstallRequest,
  RollbackRequest,
  SkillAccessView,
  SkillDetailView,
  SkillDiffView,
  SkillFileContentView,
  SkillFileTreeView,
  SkillListQuery,
  SkillListResponse,
  SkillPath,
  SkillRowViewer,
  SkillUsageView,
  SkillVersionView,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, tenant } from "../../core";
import { badRequest, conflict } from "../../lib/errors";
import { contentDisposition } from "../artifact";
import { effectiveSkillsForUser } from "./access";
import { exportSkill, exportSkills, type SkillExport } from "./export";
import { type SkillsCtx, systemSkills } from "./index";
import { installSkillFor, patchSkillInstall, uninstallSkillFor } from "./installs";
import { archiveSkill, deleteSkill, markVersionReviewed, restoreSkill, rollbackSkill } from "./lifecycle";
import { listSkills, readableSkills, rowViewerFor, type SkillBase } from "./lists";
import {
  builtinSkillDetail,
  notFound,
  readableSkill,
  skillAccessView,
  skillDetail,
  skillDiff,
  skillFileContent,
  skillFileTree,
  skillUsageView,
  skillVersions,
} from "./skill-detail";

/** Path parameters stay loose strings: a malformed id, seq or path is the one 404 (skill-detail.ts), never a 400. */
const IdParams = z.object({ id: z.string().max(100) });
const SeqParams = z.object({ id: z.string().max(100), seq: z.string().max(20) });
const FileParams = z.object({ id: z.string().max(100), seq: z.string().max(20), "*": z.string().max(1024) });
const SeqQuery = z.coerce.number().int().min(1).max(1_000_000_000);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

type OwnInstallState = { channel: string; pinned_version_id: string | null } | null;

/** The viewer's own install of the skill (channel and pin), to tell whether an act changed anything. */
async function ownInstallOf(tx: Tx, viewerId: string, skillId: string): Promise<OwnInstallState> {
  const res = await tx.execute(sql`
    select channel, pinned_version_id from app.skill_installs
     where skill_id = ${skillId}::uuid and subject = 'user' and subject_id = ${viewerId}::uuid`);
  return (res.rows[0] as OwnInstallState | undefined) ?? null;
}

/** True when a company, unit or project rule requires the skill for the viewer (D-19: "Required"). */
async function requiredFor(tx: Tx, viewerId: string, skillId: string): Promise<boolean> {
  const effective = await effectiveSkillsForUser(tx, { userId: viewerId });
  return effective.some((e) => e.skillId === skillId && e.mandatory);
}

const archivedSkill = () => conflict("This skill is archived", "skill_archived");
const requiredSkill = () => conflict("This skill is required", "skill_mandatory");
const noCandidates = () => badRequest("Personal skills have no candidate versions", "skill_invalid");

/** Exports a person may start a minute (each reads up to 50 skills' files; the import routes' kind of limit). */
export const SKILL_EXPORTS_PER_MINUTE = 20;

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
    {
      ...member,
      schema: {
        tags,
        params: IdParams,
        querystring: z.strictObject({ path: SkillPath.optional() }),
        response: { 200: z.array(SkillVersionView) },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const viewer = viewerOf(req);
      return core.db.withTenant(viewer, (tx) =>
        skillVersions(tx, perms, { viewerId: viewer.userId, skillId: req.params.id, path: req.query.path }),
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

  /**
   * Install, channel or pin, Uninstall (D-04, D-17, D-19; UI-SPEC § 2.2): the skill must be readable (else the one 404);
   * an archived one takes no install or channel change; a skill a rule requires for the viewer takes none of the three
   * (her own row, if any, stays and returns when the rule goes); a personal skill has no candidates. The helpers write
   * the one audit row per act; the route adds one `skill.updated { skillId }` frame on the viewer's own stream, only
   * when something changed, and answers her new state on the row.
   */
  const installAct = (
    req: FastifyRequest<{ Params: { id: string } }>,
    act: (tx: Tx, viewerId: string, base: SkillBase) => Promise<void>,
  ) => {
    const viewer = viewerOf(req);
    return core.db.withTenant(viewer, async (tx) => {
      const base = await readableSkill(tx, viewer.userId, req.params.id);
      const before = await ownInstallOf(tx, viewer.userId, base.id);
      await act(tx, viewer.userId, base);
      const after = await ownInstallOf(tx, viewer.userId, base.id);
      const changed =
        (before === null) !== (after === null) ||
        (before !== null &&
          after !== null &&
          (before.channel !== after.channel || before.pinned_version_id !== after.pinned_version_id));
      if (changed) {
        await core.realtime.appendEvent(tx, `user:${viewer.userId}`, EventTypes.skillUpdated, {
          skillId: base.id,
        });
      }
      const state = await rowViewerFor(tx, perms, viewer.userId, base.id);
      if (!state) throw notFound();
      return state;
    });
  };
  const target = (viewerId: string, skillId: string) => ({
    skillId,
    subject: "user" as const,
    subjectId: viewerId,
    actorUserId: viewerId,
  });

  // POST /api/v1/skills/:id/install { channel?, pinnedVersionId? }
  app.post(
    "/skills/:id/install",
    {
      ...member,
      schema: { tags, params: IdParams, body: InstallSkillRequest, response: { 200: SkillRowViewer } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return installAct(req, async (tx, viewerId, base) => {
        if (base.state === "archived") throw archivedSkill();
        if (await requiredFor(tx, viewerId, base.id)) throw requiredSkill();
        const channel = req.body.channel ?? "stable";
        if (channel === "candidate" && base.scope === "personal") throw noCandidates();
        await installSkillFor(tx, core, {
          ...target(viewerId, base.id),
          channel,
          pinnedVersionId: req.body.pinnedVersionId ?? null,
        });
      });
    },
  );

  // PATCH /api/v1/skills/:id/install { channel, pinnedVersionId }
  app.patch(
    "/skills/:id/install",
    {
      ...member,
      schema: { tags, params: IdParams, body: PatchInstallRequest, response: { 200: SkillRowViewer } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return installAct(req, async (tx, viewerId, base) => {
        if (base.state === "archived") throw archivedSkill();
        if (await requiredFor(tx, viewerId, base.id)) throw requiredSkill();
        if (req.body.channel === "candidate" && base.scope === "personal") throw noCandidates();
        await patchSkillInstall(tx, core, {
          ...target(viewerId, base.id),
          channel: req.body.channel,
          pinnedVersionId: req.body.pinnedVersionId,
        });
      });
    },
  );

  // DELETE /api/v1/skills/:id/install
  app.delete(
    "/skills/:id/install",
    { ...member, schema: { tags, params: IdParams, response: { 200: SkillRowViewer } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const viewer = viewerOf(req);
      const skillId = req.params.id;
      // 07.45 CR-01: her own install stays hers to remove when she no longer reads the skill (archived by an admin or
      // by the catalog sync, which leaves only its maintainers reading it). She named an install she has, so the answer
      // leaks nothing: the bare row state, never a title. Without an own install, the one 404 as before.
      const orphan = UUID.test(skillId)
        ? await core.db.withTenant(viewer, async (tx): Promise<SkillRowViewer | null> => {
            const [readable] = await readableSkills(tx, viewer.userId, sql`s.id = ${skillId}::uuid`);
            if (readable || !(await ownInstallOf(tx, viewer.userId, skillId))) return null;
            await uninstallSkillFor(tx, core, target(viewer.userId, skillId));
            await core.realtime.appendEvent(tx, `user:${viewer.userId}`, EventTypes.skillUpdated, {
              skillId,
            });
            const res = await tx.execute(sql`select state from app.skills where id = ${skillId}::uuid`);
            const state = (res.rows[0] as { state: string } | undefined)?.state;
            return {
              state: state === "archived" ? "archived" : "none",
              channel: "stable",
              maintainer: false,
              canInstall: false,
            };
          })
        : null;
      if (orphan) return orphan;
      return installAct(req, async (tx, viewerId, base) => {
        await uninstallSkillFor(tx, core, target(viewerId, base.id));
      });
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

  // ---------------------------------------------------------------- lifecycle acts (07.27-27, lifecycle.ts)

  /** One lifecycle act in the actor's own transaction; the act writes its audit row and frames, the answer is `ok`. */
  const lifecycleAct = async (
    req: FastifyRequest<{ Params: { id: string } }>,
    act: (tx: Tx, actorUserId: string) => Promise<void>,
  ) => {
    const viewer = viewerOf(req);
    await core.db.withTenant(viewer, (tx) => act(tx, viewer.userId));
    return { ok: true as const };
  };

  // POST /api/v1/skills/:id/rollback { seq } (D-04, U-11): also Undo (forward again).
  app.post(
    "/skills/:id/rollback",
    { ...member, schema: { tags, params: IdParams, body: RollbackRequest, response: { 200: Ok } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return lifecycleAct(req, (tx, actorUserId) =>
        rollbackSkill(tx, ctx, { actorUserId, skillId: req.params.id, seq: req.body.seq }),
      );
    },
  );

  // POST /api/v1/skills/:id/versions/:seq/reviewed (D-12, D-33): Mark as reviewed; a malformed seq is the one 404.
  app.post(
    "/skills/:id/versions/:seq/reviewed",
    { ...member, schema: { tags, params: SeqParams, response: { 200: Ok } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const seq = SeqQuery.safeParse(req.params.seq);
      return lifecycleAct(req, async (tx, actorUserId) => {
        if (!seq.success || !/^[0-9]+$/u.test(req.params.seq)) {
          // Readable or not, a version that cannot exist answers like one that does not.
          await readableSkill(tx, actorUserId, req.params.id);
          throw notFound();
        }
        await markVersionReviewed(tx, ctx, { actorUserId, skillId: req.params.id, seq: seq.data });
      });
    },
  );

  // POST /api/v1/skills/:id/archive and /restore (D-09)
  app.post(
    "/skills/:id/archive",
    { ...member, schema: { tags, params: IdParams, response: { 200: Ok } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return lifecycleAct(req, (tx, actorUserId) =>
        archiveSkill(tx, ctx, { actorUserId, skillId: req.params.id }),
      );
    },
  );
  app.post(
    "/skills/:id/restore",
    { ...member, schema: { tags, params: IdParams, response: { 200: Ok } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return lifecycleAct(req, (tx, actorUserId) =>
        restoreSkill(tx, ctx, { actorUserId, skillId: req.params.id }),
      );
    },
  );

  // DELETE /api/v1/skills/:id (D-09, D-36): a personal skill nobody else has; its objects go through the sweep.
  app.delete(
    "/skills/:id",
    { ...member, schema: { tags, params: IdParams, response: { 200: Ok } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return lifecycleAct(req, (tx, actorUserId) =>
        deleteSkill(tx, ctx, { actorUserId, skillId: req.params.id }),
      );
    },
  );
  // ---------------------------------------------------------------- usage, access and export (07.27-27)

  // GET /api/v1/skills/:id/usage (D-16): counts for any reader, never a person.
  app.get(
    "/skills/:id/usage",
    { ...member, schema: { tags, params: IdParams, response: { 200: SkillUsageView } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const viewer = viewerOf(req);
      return core.db.withTenant(viewer, (tx) =>
        skillUsageView(tx, { viewerId: viewer.userId, skillId: req.params.id }),
      );
    },
  );

  // GET /api/v1/skills/:id/access (D-05, D-18, D-19, D-26): its maintainers only.
  app.get(
    "/skills/:id/access",
    { ...member, schema: { tags, params: IdParams, response: { 200: SkillAccessView } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const viewer = viewerOf(req);
      return core.db.withTenant(viewer, (tx) =>
        skillAccessView(tx, { core, perms, storage: ctx.storage }, req, {
          viewerId: viewer.userId,
          skillId: req.params.id,
        }),
      );
    },
  );

  /**
   * Export (D-30, § 8.6): the ZIP is built in the viewer's transaction after every id was decided (export.ts), then sent
   * as a forced download under the skill's name (`contentDisposition`, attachment). Rate-limited per person.
   */
  const exportLimit = app.rateLimit({
    max: SKILL_EXPORTS_PER_MINUTE,
    timeWindow: "1 minute",
    keyGenerator: (req: FastifyRequest) => `skill-export:${req.auth?.userId ?? req.ip}`,
  });
  const exporter = {
    config: { authz: "user" as const },
    onRequest: [core.identity.requireUser, exportLimit],
    preHandler: [perms.requirePermission("skill.use")],
  };
  const sendZip = (reply: FastifyReply, zip: SkillExport) =>
    reply
      .header("cache-control", "no-store")
      .header("content-disposition", contentDisposition(zip.fileName, "attachment"))
      .header("x-content-type-options", "nosniff")
      .type("application/zip")
      .send(Buffer.from(zip.bytes));

  // GET /api/v1/skills/:id/export?seq=
  app.get(
    "/skills/:id/export",
    {
      ...exporter,
      schema: { tags, params: IdParams, querystring: z.strictObject({ seq: SeqQuery.optional() }) },
    },
    async (req, reply) => {
      const viewer = viewerOf(req);
      const zip = await core.db.withTenant(viewer, (tx) =>
        exportSkill(
          tx,
          { core, storage: ctx.storage },
          {
            viewerId: viewer.userId,
            skillId: req.params.id,
            ...(req.query.seq !== undefined ? { seq: req.query.seq } : {}),
          },
        ),
      );
      return sendZip(reply, zip);
    },
  );

  // POST /api/v1/skills/export { ids } (1 to 50 skills)
  app.post(
    "/skills/export",
    { ...exporter, schema: { tags, body: ExportSkillsRequest } },
    async (req, reply) => {
      const viewer = viewerOf(req);
      const zip = await core.db.withTenant(viewer, (tx) =>
        exportSkills(tx, { core, storage: ctx.storage }, { viewerId: viewer.userId, ids: req.body.ids }),
      );
      return sendZip(reply, zip);
    },
  );
}
