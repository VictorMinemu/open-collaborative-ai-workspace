import {
  ApplyImportRequest,
  ApplyImportResponse,
  CreateImportRequest,
  CreateImportResponse,
  IdParams,
  ImportListResponse,
  ImportView,
  UndoPreview,
} from "@ocw/contracts";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, tenant } from "../../core";
import {
  applyImport,
  attachPaste,
  createImport,
  discardImport,
  type ImportCtx,
  type ImportViewer,
  importView,
  LoosePasteText,
  listImports,
  markUploaded,
  undoImport,
  undoPreview,
} from "./service";

/**
 * The create body as the route reads it: an archive exactly as `CreateImportRequest` says, a paste with any text up to
 * the body limit, so an answer over 256 KiB reaches `parsePaste` and is answered 422 `paste_too_long` (UI-SPEC § 4.7)
 * rather than a schema 400. The service parses the archive branch with the contract again.
 */
const CreateImportBody = z.discriminatedUnion("source", [
  CreateImportRequest.options[0],
  z.strictObject({ source: z.literal("paste"), text: LoosePasteText }),
]);
/** `AttachPasteRequest` with the same loose text (the service refuses over 256 KiB with its code). */
const AttachPasteBody = z.strictObject({ text: LoosePasteText });

/** Import actions a person may take in a minute (create, uploaded, apply). */
export const IMPORT_ACTIONS_PER_MINUTE = 20;

/**
 * Phase 07.26 (D-14, D-15, D-17, D-20; UI-SPEC R9): the import routes, for a signed-in member only (bots and devices
 * never reach them). Each runs in the caller's tenant transaction and touches only the caller's own import and agent:
 * there is nothing to decide beyond being signed in (`markDecided`), the owner filter and the owner-only policy keep
 * everyone else out (404), and the memory module decides the write into the person's private scope. Answers are
 * `no-store`; the mutating routes share one per-person limiter, checked before the body is read.
 *
 * - `POST /api/v1/agents/:id/imports`: a presigned upload for an export, or a pasted answer (ready at once; 07.26-26).
 * - `GET /api/v1/agents/:id/imports`: the person's last 20 imports for their agent and the upload limit (07.26-26).
 * - `POST /api/v1/imports/:id/uploaded`: the upload finished; the parse job is queued.
 * - `GET /api/v1/imports/:id`: the import and its preview.
 * - `POST /api/v1/imports/:id/paste`: a pasted answer joins a ChatGPT or Claude import (07.26-26).
 * - `POST /api/v1/imports/:id/discard`: drop a preview, or cancel an upload or a read (07.26-26).
 * - `POST /api/v1/imports/:id/apply`: the chosen items and the reviewed hash.
 * - `GET /api/v1/imports/:id/undo-preview`: the files Undo deletes and the ones kept (07.26-26).
 * - `POST /api/v1/imports/:id/undo`: delete the unchanged files, keep the edited ones (07.26-26).
 */
export function registerImportRoutes(app: App, ctx: ImportCtx): void {
  const { core } = ctx;
  const tags = ["assistant-import"];
  const limit = app.rateLimit({
    max: IMPORT_ACTIONS_PER_MINUTE,
    timeWindow: "1 minute",
    keyGenerator: (req: FastifyRequest) => `import:${req.auth?.userId ?? req.ip}`,
  });
  const user = { config: { authz: "user" as const }, onRequest: core.identity.requireUser };
  const limited = { config: { authz: "user" as const }, onRequest: [core.identity.requireUser, limit] };
  const viewerOf = (req: FastifyRequest): ImportViewer => {
    markDecided(req);
    return { ...tenant(req), userId: authOf(req).userId };
  };

  // POST /api/v1/agents/:id/imports (D-14, D-15)
  app.post(
    "/agents/:id/imports",
    {
      ...limited,
      schema: { tags, params: IdParams, body: CreateImportBody, response: { 200: CreateImportResponse } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return createImport(ctx, viewerOf(req), req.params.id, req.body);
    },
  );

  // GET /api/v1/agents/:id/imports (D-20; UI-SPEC § 4.5)
  app.get(
    "/agents/:id/imports",
    { ...user, schema: { tags, params: IdParams, response: { 200: ImportListResponse } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const viewer = viewerOf(req);
      return core.db.withTenant(viewer, (tx) => listImports(ctx, tx, viewer, req.params.id));
    },
  );

  // POST /api/v1/imports/:id/uploaded (D-15, D-19)
  app.post(
    "/imports/:id/uploaded",
    { ...limited, schema: { tags, params: IdParams, response: { 200: ImportView } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return markUploaded(ctx, viewerOf(req), req.params.id);
    },
  );

  // GET /api/v1/imports/:id (D-20)
  app.get(
    "/imports/:id",
    { ...user, schema: { tags, params: IdParams, response: { 200: ImportView } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const viewer = viewerOf(req);
      return core.db.withTenant(viewer, (tx) => importView(tx, viewer, req.params.id));
    },
  );

  // POST /api/v1/imports/:id/paste (D-14; UI-SPEC § 4.3)
  app.post(
    "/imports/:id/paste",
    { ...limited, schema: { tags, params: IdParams, body: AttachPasteBody, response: { 200: ImportView } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return attachPaste(ctx, viewerOf(req), req.params.id, req.body.text);
    },
  );

  // POST /api/v1/imports/:id/discard (D-19; UI-SPEC § 4.6, § 4.9)
  app.post(
    "/imports/:id/discard",
    { ...limited, schema: { tags, params: IdParams, response: { 200: ImportView } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return discardImport(ctx, viewerOf(req), req.params.id);
    },
  );

  // POST /api/v1/imports/:id/apply (D-17, D-18, D-20)
  app.post(
    "/imports/:id/apply",
    {
      ...limited,
      schema: { tags, params: IdParams, body: ApplyImportRequest, response: { 200: ApplyImportResponse } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return applyImport(ctx, viewerOf(req), req.params.id, req.body);
    },
  );

  // GET /api/v1/imports/:id/undo-preview (D-19; UI-SPEC § 4.13)
  app.get(
    "/imports/:id/undo-preview",
    { ...user, schema: { tags, params: IdParams, response: { 200: UndoPreview } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const viewer = viewerOf(req);
      return core.db.withTenant(viewer, (tx) => undoPreview(tx, viewer, req.params.id));
    },
  );

  // POST /api/v1/imports/:id/undo (D-19)
  app.post(
    "/imports/:id/undo",
    { ...limited, schema: { tags, params: IdParams, response: { 200: UndoPreview } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return undoImport(ctx, viewerOf(req), req.params.id);
    },
  );
}
