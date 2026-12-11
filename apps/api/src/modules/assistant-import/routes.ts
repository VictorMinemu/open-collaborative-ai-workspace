import {
  ApplyImportRequest,
  ApplyImportResponse,
  CreateImportRequest,
  CreateImportResponse,
  IdParams,
  ImportView,
} from "@ocw/contracts";
import type { FastifyRequest } from "fastify";
import { markDecided } from "../../authz";
import { type App, authOf, tenant } from "../../core";
import {
  applyImport,
  createImport,
  type ImportCtx,
  type ImportViewer,
  importView,
  markUploaded,
} from "./service";

/** Import actions a person may take in a minute (create, uploaded, apply). */
export const IMPORT_ACTIONS_PER_MINUTE = 20;

/**
 * Phase 07.26 (D-14, D-15, D-17, D-20; UI-SPEC R9): the import routes, for a signed-in member only (bots and devices
 * never reach them). Each runs in the caller's tenant transaction and touches only the caller's own import and agent:
 * there is nothing to decide beyond being signed in (`markDecided`), the owner filter and the owner-only policy keep
 * everyone else out (404), and the memory module decides the write into the person's private scope. Answers are
 * `no-store`; the mutating routes share one per-person limiter, checked before the body is read.
 *
 * - `POST /api/v1/agents/:id/imports`: a presigned upload for an export (the paste branch is plan 26's).
 * - `POST /api/v1/imports/:id/uploaded`: the upload finished; the parse job is queued.
 * - `GET /api/v1/imports/:id`: the import and its preview.
 * - `POST /api/v1/imports/:id/apply`: the chosen items and the reviewed hash.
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
      schema: { tags, params: IdParams, body: CreateImportRequest, response: { 200: CreateImportResponse } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return createImport(ctx, viewerOf(req), req.params.id, req.body);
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
}
