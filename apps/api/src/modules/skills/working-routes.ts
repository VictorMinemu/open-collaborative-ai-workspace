import {
  CreateSkillRequest,
  CreateSkillResponse,
  LoadDraftRequest,
  PutWorkingFileRequest,
  RenameWorkingFileRequest,
  SaveVersionRequest,
  SaveVersionResponse,
  StartWorkingUploadRequest,
  WorkingCopyView,
  WorkingUploadView,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, tenant } from "../../core";
import { HttpError } from "../../lib/errors";
import { createSkillFromForm, skillInvalid } from "./create";
import type { SkillsCtx } from "./index";
import {
  deleteWorkingFile,
  discardWorkingCopy,
  getWorkingCopy,
  loadDraftIntoWorkingCopy,
  putWorkingFile,
  renameWorkingFile,
  saveWorkingCopy,
  startWorkingUpload,
} from "./working";

const IdParams = z.object({ id: z.string().max(100) });
const FileParams = z.object({ id: z.string().max(100), "*": z.string().max(1024) });

/**
 * A request body parsed against its contract, as the skills routes refuse it: any failure is the one 400
 * `skill_invalid` (never Fastify's validation dump, which would echo the request's shape). The route keeps the schema
 * for the API docs and attaches the validation result instead of throwing it (`attachValidation`).
 */
function bodyOf<T extends z.ZodType>(req: FastifyRequest, schema: T): z.infer<T> {
  if (req.validationError) throw skillInvalid("This request is not valid");
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) throw skillInvalid("This request is not valid");
  return parsed.data;
}

/**
 * A person's skill authoring routes [07.27-26] (D-12, D-13, D-59; UI-SPEC R5, R7): `POST /skills` creates a personal
 * skill from the form (grain `skill.create`); the working-copy routes below edit, upload, rename, delete, load a draft,
 * Save version and Discard (grain `skill.use`; maintainers only, decided in `working.ts`).
 *
 * Every route is a signed-in member's (`authz: "user"`), answers `no-store`, and runs in one tenant transaction as the
 * person. Skill text is data in the request and the answer only: never a log line or an audit row.
 */
export function registerSkillWorkingRoutes(app: App, ctx: SkillsCtx): void {
  const { core, perms } = ctx;
  const tags = ["skills"];
  const creator = {
    config: { authz: "user" as const },
    attachValidation: true,
    preHandler: [core.identity.requireUser, perms.requirePermission("skill.create")],
  };
  const actorOf = (req: FastifyRequest) => {
    markDecided(req);
    return { ...tenant(req), userId: authOf(req).userId };
  };

  // POST /api/v1/skills (R7, D-13): a new personal skill from the form, optionally closing an agent's draft card.
  app.post(
    "/skills",
    { ...creator, schema: { tags, body: CreateSkillRequest, response: { 201: CreateSkillResponse } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const request = bodyOf(req, CreateSkillRequest);
      const actor = actorOf(req);
      const { skillId } = await core.db.withTenant(actor, (tx) =>
        createSkillFromForm(tx, ctx, { userId: actor.userId, request }),
      );
      return reply.status(201).send({ skillId });
    },
  );

  const maintainer = {
    config: { authz: "user" as const },
    attachValidation: true,
    preHandler: [core.identity.requireUser, perms.requirePermission("skill.use")],
  };
  /** One act on the actor's own working copy of `:id`, in her own tenant transaction, answered `no-store`. */
  const onCopy = <T>(
    req: FastifyRequest<{ Params: { id: string } }>,
    reply: { header(name: string, value: string): unknown },
    act: (tx: Tx, who: { userId: string; skillId: string }) => Promise<T>,
  ): Promise<T> => {
    reply.header("cache-control", "no-store");
    const actor = actorOf(req);
    return core.db.withTenant(actor, (tx) => act(tx, { userId: actor.userId, skillId: req.params.id }));
  };

  // GET /api/v1/skills/:id/working (R5, D-59): the viewer's own working copy.
  app.get(
    "/skills/:id/working",
    { ...maintainer, schema: { tags, params: IdParams, response: { 200: WorkingCopyView } } },
    (req, reply) => onCopy(req, reply, (tx, who) => getWorkingCopy(tx, ctx, who)),
  );

  // DELETE /api/v1/skills/:id/working: Discard every change.
  app.delete(
    "/skills/:id/working",
    { ...maintainer, schema: { tags, params: IdParams, response: { 200: WorkingCopyView } } },
    (req, reply) => onCopy(req, reply, (tx, who) => discardWorkingCopy(tx, ctx, who)),
  );

  // PUT /api/v1/skills/:id/working/files/* { text, baseSha }: one text file; the tail is a contracts `SkillPath`.
  app.put(
    "/skills/:id/working/files/*",
    {
      ...maintainer,
      schema: { tags, params: FileParams, body: PutWorkingFileRequest, response: { 200: WorkingCopyView } },
    },
    (req, reply) => {
      const request = bodyOf(req, PutWorkingFileRequest);
      const path = (req.params as { "*": string })["*"];
      return onCopy(req, reply, (tx, who) => putWorkingFile(tx, ctx, { ...who, path, request }));
    },
  );

  // DELETE /api/v1/skills/:id/working/files/*: one file leaves the working tree.
  app.delete(
    "/skills/:id/working/files/*",
    { ...maintainer, schema: { tags, params: FileParams, response: { 200: WorkingCopyView } } },
    (req, reply) => {
      const path = (req.params as { "*": string })["*"];
      return onCopy(req, reply, (tx, who) => deleteWorkingFile(tx, ctx, { ...who, path }));
    },
  );

  // POST /api/v1/skills/:id/working/upload { path, bytes, contentType, sha256 }: a presigned PUT for one binary.
  app.post(
    "/skills/:id/working/upload",
    {
      ...maintainer,
      schema: {
        tags,
        params: IdParams,
        body: StartWorkingUploadRequest,
        response: { 200: WorkingUploadView },
      },
    },
    (req, reply) => {
      const request = bodyOf(req, StartWorkingUploadRequest);
      return onCopy(req, reply, (tx, who) => startWorkingUpload(tx, ctx, { ...who, request }));
    },
  );

  // POST /api/v1/skills/:id/working/rename { from, to }
  app.post(
    "/skills/:id/working/rename",
    {
      ...maintainer,
      schema: { tags, params: IdParams, body: RenameWorkingFileRequest, response: { 200: WorkingCopyView } },
    },
    (req, reply) => {
      const request = bodyOf(req, RenameWorkingFileRequest);
      return onCopy(req, reply, (tx, who) => renameWorkingFile(tx, ctx, { ...who, request }));
    },
  );

  // POST /api/v1/skills/:id/working/load-draft { draftId } (D-12): an agent's update draft into the working copy.
  app.post(
    "/skills/:id/working/load-draft",
    {
      ...maintainer,
      schema: { tags, params: IdParams, body: LoadDraftRequest, response: { 200: WorkingCopyView } },
    },
    (req, reply) => {
      const { draftId } = bodyOf(req, LoadDraftRequest);
      return onCopy(req, reply, (tx, who) => loadDraftIntoWorkingCopy(tx, ctx, { ...who, draftId }));
    },
  );

  // POST /api/v1/skills/:id/working/save { bump, changelog } (D-04, D-59): Save version. A base that moved keeps the
  // rebased copy (committed) and answers 409 `skill_base_moved` with the files changed on both sides.
  app.post(
    "/skills/:id/working/save",
    {
      ...maintainer,
      schema: { tags, params: IdParams, body: SaveVersionRequest, response: { 201: SaveVersionResponse } },
    },
    async (req, reply) => {
      const request = bodyOf(req, SaveVersionRequest);
      const result = await onCopy(req, reply, (tx, who) => saveWorkingCopy(tx, ctx, { ...who, request }));
      if (!result.ok) {
        throw new HttpError(409, "skill_base_moved", "This skill changed since you started", result.conflict);
      }
      return reply.status(201).send(result.ref);
    },
  );
}
