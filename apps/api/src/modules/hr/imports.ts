import {
  HR_IMPORT_BASE64_MAX,
  HrImportApplied,
  HrImportApplyRequest,
  HrImportCreate,
  HrImportParsed,
  HrImportPreviewRequest,
  HrImportPreviewResult,
  IdParams,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import { type App, type Core, tenant } from "../../core";
import type { ObjectStorage } from "../artifact";
import { orgResource, type PermissionService } from "../organization";
import { requireHrManager, userOf, withHrLens } from "./access";
import { applyImport, createImport, type ImportDeps, previewImport, purgeImportFile } from "./import-service";

/**
 * Phase 07.21 (D-05, D-25, D-42, PD-12, PD-16; ADR-0056): the Excel history import's routes. Managers only: `hr.read`
 * first (the module's deny included), then `hr.manage` decided for the request, then the HR lens for the work (a
 * member answers 403 `manager_only`; another organization's import is 404). The work is `import-service.ts`.
 *
 * - `POST /hr/imports { attachmentId }`: the caller's own upload → the sheets (10 imports a minute).
 * - `POST /hr/imports/:id/preview { mapping, resolutions }`: the preview, its hash and the explanation.
 * - `POST /hr/imports/:id/apply { previewHash }`: Confirm.
 */

/** Imports a manager may start in a minute (each one runs the bounded reader). */
export const HR_IMPORTS_PER_MINUTE = 10;
/** Previews a manager may ask for in a minute (each one reads the file again). */
export const HR_IMPORT_PREVIEWS_PER_MINUTE = 30;
/** A body carrying a workbook in base64 (5 MiB → about 7 MiB) plus a mapping and its name resolutions. */
const IMPORT_BODY_LIMIT = HR_IMPORT_BASE64_MAX + 1024 * 1024;

export function registerHrImportRoutes(
  app: App,
  core: Core,
  perms: PermissionService,
  deps: { storage: ObjectStorage | null },
): void {
  const tags = ["hr"];
  const user = { config: { authz: "user" as const }, onRequest: core.identity.requireUser };
  const svc: ImportDeps = { core, storage: deps.storage };

  const asManager =
    (req: FastifyRequest) =>
    <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
      core.db.withTenant(tenant(req), async (tx) => {
        await perms.assertCan(req, tx, "hr.read", orgResource());
        await requireHrManager(perms, req, tx);
        return withHrLens(tx, perms, userOf(req), () => fn(tx));
      });

  // Checked after requireUser, so the key is the user.
  const importLimit = app.rateLimit({
    max: HR_IMPORTS_PER_MINUTE,
    timeWindow: "1 minute",
    keyGenerator: (req: FastifyRequest) => `hr-import:${req.auth?.userId ?? req.ip}`,
  });
  const previewLimit = app.rateLimit({
    max: HR_IMPORT_PREVIEWS_PER_MINUTE,
    timeWindow: "1 minute",
    keyGenerator: (req: FastifyRequest) => `hr-import-preview:${req.auth?.userId ?? req.ip}`,
  });

  app.post(
    "/hr/imports",
    {
      ...user,
      preHandler: importLimit,
      schema: { tags, body: HrImportCreate, response: { 200: HrImportParsed } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return createImport(svc, asManager(req), {
        userId: userOf(req),
        file: { attachmentId: req.body.attachmentId },
      });
    },
  );

  app.post(
    "/hr/imports/:id/preview",
    {
      ...user,
      bodyLimit: IMPORT_BODY_LIMIT,
      preHandler: previewLimit,
      schema: {
        tags,
        params: IdParams,
        body: HrImportPreviewRequest,
        response: { 200: HrImportPreviewResult },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return previewImport(svc, asManager(req), {
        importId: req.params.id,
        mapping: req.body.mapping,
        resolutions: req.body.resolutions,
        ...(req.body.fileBase64 === undefined ? {} : { fileBase64: req.body.fileBase64 }),
      });
    },
  );

  app.post(
    "/hr/imports/:id/apply",
    {
      ...user,
      schema: { tags, params: IdParams, body: HrImportApplyRequest, response: { 200: HrImportApplied } },
    },
    async (req) => {
      const out = await asManager(req)((tx) =>
        applyImport(svc, tx, {
          importId: req.params.id,
          previewHash: req.body.previewHash,
          userId: userOf(req),
        }),
      );
      // The stored workbook is deleted once the history is in (PD-17).
      await purgeImportFile(svc, out.file);
      return out.applied;
    },
  );
}
