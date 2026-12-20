import {
  IdParams,
  PersonalExportCancel,
  PersonalExportChoices,
  PersonalExportChoicesQuery,
  PersonalExportCurrent,
  PersonalExportReceipt,
  PersonalExportRequest,
  PersonalExportStatus,
} from "@ocw/contracts";
import type { FastifyReply, FastifyRequest } from "fastify";
import { type App, type Core, tenant } from "../../core";
import { auditedChange, reviewEvent, reviewRateLimit } from "../../lib/delegation-boundary";
import { notFound } from "../../lib/errors";
import { privatePerson } from "../identity";
import { createPermissionService, userResource } from "../organization";
import { type ExportDeps, exportContext, requireLiveOwner } from "./context";
import { exportChoices } from "./inventory";
import { issueReceipt } from "./receipts";
import {
  currentExport,
  describeExport,
  exportStatus,
  lockExport,
  requestExport,
  retireExport,
} from "./request";

function requestSignal(reply: FastifyReply) {
  const stop = new AbortController();
  reply.raw.once("close", () => {
    if (!reply.raw.writableFinished) stop.abort();
  });
  return AbortSignal.any([stop.signal, AbortSignal.timeout(180_000)]);
}
export function exportUser(core: Core) {
  const perms = createPermissionService(core);
  return {
    config: { authz: "user" as const },
    onRequest: [
      async (_req: FastifyRequest, reply: FastifyReply) => {
        reply
          .header("cache-control", "private, no-store")
          .header("referrer-policy", "no-referrer")
          .header("x-content-type-options", "nosniff");
      },
      core.identity.requireUser,
      async (req: FastifyRequest) => {
        const { userId } = await privatePerson(core, req);
        await core.db.withTenant(tenant(req), (tx) =>
          perms.assertCan(req, tx, "account.manage", userResource(userId, userId)),
        );
      },
    ],
  };
}

export function registerExportRoutes(app: App, core: Core, deps: ExportDeps) {
  const base = "/me/exports",
    tags = ["account"],
    user = exportUser(core);
  const preview = reviewRateLimit(app, "preview");
  const create = reviewRateLimit(app, "confirm");
  app.post(
    `${base}/:id/receipt`,
    {
      ...user,
      schema: {
        tags,
        params: IdParams,
        body: PersonalExportCancel,
        response: { 200: PersonalExportReceipt },
      },
    },
    async (req) => {
      return issueReceipt(exportContext(core, deps), tenant(req), req.params.id);
    },
  );
  app.get(
    `${base}/choices`,
    {
      ...user,
      schema: { tags, querystring: PersonalExportChoicesQuery, response: { 200: PersonalExportChoices } },
    },
    async (req, reply) => {
      await preview(req);
      const { category, cursor } = req.query;
      return exportChoices(exportContext(core, deps), tenant(req), category, cursor, requestSignal(reply));
    },
  );
  app.post(
    base,
    { ...user, schema: { tags, body: PersonalExportRequest, response: { 202: PersonalExportStatus } } },
    async (req, reply) => {
      await create(req);
      const result = await requestExport(
        exportContext(core, deps),
        tenant(req),
        req.body,
        requestSignal(reply),
      );
      return reply.code(202).send(result);
    },
  );
  app.get(base, { ...user, schema: { tags, response: { 200: PersonalExportCurrent } } }, async (req) => {
    const ctx = exportContext(core, deps);
    return core.db.withTenant(tenant(req), async (tx) => {
      await requireLiveOwner(ctx, tx);
      const row = await lockExport(tx);
      return { latest: row ? await exportStatus(tx, await currentExport(ctx, tx, row)) : null };
    });
  });
  app.get(
    `${base}/:id`,
    { ...user, schema: { tags, params: IdParams, response: { 200: PersonalExportStatus } } },
    async (req) => {
      const ctx = exportContext(core, deps);
      return core.db.withTenant(tenant(req), async (tx) => {
        await requireLiveOwner(ctx, tx);
        const row = await lockExport(tx, req.params.id);
        if (!row) throw notFound();
        return exportStatus(tx, await currentExport(ctx, tx, row));
      });
    },
  );
  app.post(
    `${base}/:id/cancel`,
    {
      ...user,
      schema: { tags, params: IdParams, body: PersonalExportCancel, response: { 200: PersonalExportStatus } },
    },
    async (req) => {
      const id = req.params.id;
      // Immediate removal remains available during a storage or worker outage.
      const ctx = { core, perms: createPermissionService(core) };
      return auditedChange(
        core,
        tenant(req),
        reviewEvent("personal_export.cancel", { resourceId: id }),
        async (tx) => {
          await requireLiveOwner(ctx, tx);
          const row = await lockExport(tx, id);
          if (!row) throw notFound();
          return describeExport(await retireExport(ctx, tx, row, "cancelled"));
        },
      );
    },
  );
}
