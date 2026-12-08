import {
  HR_IMPORT_BASE64_MAX,
  HrImportApplied,
  HrImportApplyRequest,
  HrImportCreate,
  HrImportDirectCreate,
  HrImportDiscarded,
  HrImportParsed,
  HrImportPreviewRequest,
  HrImportPreviewResult,
  HrImportTemplate,
  HrImportTemplateCreate,
  IdParams,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { type App, type Core, tenant } from "../../core";
import type { ObjectStorage } from "../artifact";
import { orgResource, type PermissionService } from "../organization";
import { requireHrManager, userOf, withHrLens } from "./access";
import {
  applyImport,
  createImport,
  deleteTemplate,
  discardImport,
  type ImportDeps,
  listTemplates,
  previewImport,
  purgeImportFile,
  saveTemplate,
} from "./import-service";

/**
 * Phase 07.21 (D-05, D-25, D-42, PD-12, PD-16; ADR-0056): the Excel history import's routes. Managers only: `hr.read`
 * first (the module's deny included), then `hr.manage` decided for the request, then the HR lens for the work (a
 * member answers 403 `manager_only`; another organization's import is 404). The work is `import-service.ts`.
 *
 * - `POST /hr/imports { attachmentId }`: the caller's own upload → the sheets (10 imports a minute, shared with direct).
 * - `POST /hr/imports/direct { fileBase64 }`: the same with the bytes held for the request only (D-42).
 * - `POST /hr/imports/:id/preview { mapping, resolutions, fileBase64? }`: the preview, its hash and the explanation.
 * - `POST /hr/imports/:id/apply { previewHash }`: Confirm.
 * - `POST /hr/imports/:id/discard`: ends it unapplied.
 * - `GET|POST /hr/import-templates`, `DELETE /hr/import-templates/:id`: saved mappings, one name per organization.
 * An applied or discarded import's stored workbook is deleted once its transaction committed (PD-17).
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

  /**
   * Review WR-06: the manager check as an `onRequest` hook, so a member is refused before Fastify buffers, parses and
   * validates a body of up to `IMPORT_BODY_LIMIT`. The handler's transaction checks again with the lens.
   */
  const managerGate = async (req: FastifyRequest): Promise<void> => {
    await core.db.withTenant(tenant(req), async (tx) => {
      await perms.assertCan(req, tx, "hr.read", orgResource());
      await requireHrManager(perms, req, tx);
    });
  };

  // Checked after requireUser, so the key is the user. One limiter for both ways in. Both limiters run in `onRequest`
  // (WR-06), before the body is read, so a request that would not validate still counts.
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
  /** Before the body: the user, the throttle, then the manager check (WR-06). */
  const gated = (limit: typeof importLimit) => ({
    config: { authz: "user" as const },
    onRequest: [core.identity.requireUser, limit, managerGate],
  });

  app.post(
    "/hr/imports",
    {
      ...gated(importLimit),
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
    "/hr/imports/direct",
    {
      ...gated(importLimit),
      bodyLimit: IMPORT_BODY_LIMIT,
      schema: { tags, body: HrImportDirectCreate, response: { 200: HrImportParsed } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return createImport(svc, asManager(req), {
        userId: userOf(req),
        file: { fileBase64: req.body.fileBase64 },
      });
    },
  );

  app.post(
    "/hr/imports/:id/preview",
    {
      ...gated(previewLimit),
      bodyLimit: IMPORT_BODY_LIMIT,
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
        userId: userOf(req),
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
      await purgeImportFile(svc, out.file);
      return out.applied;
    },
  );

  app.post(
    "/hr/imports/:id/discard",
    { ...user, schema: { tags, params: IdParams, response: { 200: HrImportDiscarded } } },
    async (req) => {
      const out = await asManager(req)((tx) => discardImport(svc, tx, req.params.id));
      if (out.file) await purgeImportFile(svc, out.file);
      return out.discarded;
    },
  );

  app.get(
    "/hr/import-templates",
    { ...user, schema: { tags, response: { 200: z.array(HrImportTemplate) } } },
    async (req) => asManager(req)((tx) => listTemplates(tx)),
  );
  app.post(
    "/hr/import-templates",
    { ...user, schema: { tags, body: HrImportTemplateCreate, response: { 200: HrImportTemplate } } },
    async (req) => asManager(req)((tx) => saveTemplate(core, tx, req.body, userOf(req))),
  );
  app.delete(
    "/hr/import-templates/:id",
    { ...user, schema: { tags, params: IdParams, response: { 200: z.strictObject({ id: z.uuid() }) } } },
    async (req) => asManager(req)((tx) => deleteTemplate(core, tx, req.params.id)),
  );
}
