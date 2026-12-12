import {
  ApplySkillImportRequest,
  Id,
  IdParams,
  IsoDateTime,
  SkillImportView,
  STORE_SKILL_LIMITS,
} from "@ocw/contracts";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../../authz";
import { type App, authOf, tenant } from "../../../core";
import type { SkillsCtx } from "../index";
import { applySkillImport } from "./apply";
import {
  discardSkillImport,
  markSkillImportUploaded,
  SkillImportBody,
  type SkillImportViewer,
  skillImportsToday,
  skillImportView,
  startSkillImport,
} from "./service";

/** Import actions a person may take in a minute (create, uploaded, apply, discard). */
export const SKILL_IMPORT_ACTIONS_PER_MINUTE = 20;

/** The create answer: the import's id, and for a ZIP the presigned upload. */
const StartSkillImportResponse = z.strictObject({
  importId: Id,
  upload: z.strictObject({ url: z.string(), expiresAt: IsoDateTime }).optional(),
});

const Text = z.string().min(1).max(200);
const Count = z.number().int().min(0);

/** The apply answer (UI-SPEC § 8.5): the new skills, the new version of an updated one, or no change. */
const ApplySkillImportResponse = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("created"),
    skills: z
      .array(z.strictObject({ skillId: Id, name: Text, title: Text }))
      .max(STORE_SKILL_LIMITS.importSkills),
  }),
  z.strictObject({
    outcome: z.literal("version"),
    skillId: Id,
    versionId: Id,
    seq: Count,
    semver: Text,
    title: Text,
  }),
  z.strictObject({ outcome: z.literal("unchanged"), skillId: Id }),
]);

/** Today's count, the daily limit, the allowed Git sites and the upload cap (UI-SPEC § 8.1). */
const SkillImportsTodayResponse = z.strictObject({
  count: Count,
  limit: Count,
  allowedHosts: z.array(z.string().max(253)).max(100),
  maxBytes: Count.nullable(),
});

/**
 * Imports [07.27-16, -28] (D-29, D-34, D-50; UI-SPEC R13): a ZIP upload or a Git URL into a scanned preview, for a
 * signed-in member only (bots and devices never reach them). The service decides `skill.create`; each import is its
 * owner's alone (owner filter + owner-only policies: anyone else gets 404). Answers are `no-store`; the mutating routes
 * share one per-person limiter, checked before the body is read.
 *
 * - `POST /api/v1/skill-imports`: a presigned upload for a ZIP, or a Git URL checked and queued.
 * - `POST /api/v1/skill-imports/:id/uploaded`: the upload finished; the parse job is queued.
 * - `GET /api/v1/skill-imports/:id`: the import and its preview.
 * - `POST /api/v1/skill-imports/:id/apply`: the chosen skills, bound to the preview hash [07.27-28].
 * - `POST /api/v1/skill-imports/:id/discard`: the import dropped with its staged files [07.27-28].
 * - `GET /api/v1/me/skill-imports/today`: today's count, the limit, the allowed Git sites, the upload cap [07.27-28].
 */
export function registerSkillImportRoutes(app: App, ctx: SkillsCtx): void {
  const { core, storage } = ctx;
  const tags = ["skills"];
  const limit = app.rateLimit({
    max: SKILL_IMPORT_ACTIONS_PER_MINUTE,
    timeWindow: "1 minute",
    keyGenerator: (req: FastifyRequest) => `skill-import:${req.auth?.userId ?? req.ip}`,
  });
  const user = { config: { authz: "user" as const }, onRequest: core.identity.requireUser };
  const limited = { config: { authz: "user" as const }, onRequest: [core.identity.requireUser, limit] };
  const viewerOf = (req: FastifyRequest): SkillImportViewer => {
    markDecided(req);
    return { ...tenant(req), userId: authOf(req).userId };
  };

  // POST /api/v1/skill-imports (D-29, D-50)
  app.post(
    "/skill-imports",
    { ...limited, schema: { tags, body: SkillImportBody, response: { 200: StartSkillImportResponse } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return startSkillImport(core, storage, viewerOf(req), req.body);
    },
  );

  // POST /api/v1/skill-imports/:id/uploaded (D-29)
  app.post(
    "/skill-imports/:id/uploaded",
    { ...limited, schema: { tags, params: IdParams, response: { 200: SkillImportView } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return markSkillImportUploaded(core, storage, viewerOf(req), req.params.id);
    },
  );

  // GET /api/v1/skill-imports/:id (R13)
  app.get(
    "/skill-imports/:id",
    { ...user, schema: { tags, params: IdParams, response: { 200: SkillImportView } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const viewer = viewerOf(req);
      return core.db.withTenant(viewer, (tx) => skillImportView(tx, viewer, req.params.id));
    },
  );

  // POST /api/v1/skill-imports/:id/apply (D-29, D-58)
  app.post(
    "/skill-imports/:id/apply",
    {
      ...limited,
      schema: {
        tags,
        params: IdParams,
        body: ApplySkillImportRequest,
        response: { 200: ApplySkillImportResponse },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return applySkillImport(ctx, viewerOf(req), req.params.id, req.body);
    },
  );

  // POST /api/v1/skill-imports/:id/discard (D-29)
  app.post(
    "/skill-imports/:id/discard",
    { ...limited, schema: { tags, params: IdParams, response: { 200: SkillImportView } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return discardSkillImport(core, storage, viewerOf(req), req.params.id);
    },
  );

  // GET /api/v1/me/skill-imports/today (R13)
  app.get(
    "/me/skill-imports/today",
    { ...user, schema: { tags, response: { 200: SkillImportsTodayResponse } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const viewer = viewerOf(req);
      return core.db.withTenant(viewer, (tx) => skillImportsToday(core, storage, tx, viewer));
    },
  );
}
