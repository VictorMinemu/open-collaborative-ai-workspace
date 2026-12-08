import {
  HrBuildAccepted,
  HrBuildRequest,
  HrFxLatestQuery,
  HrFxRate,
  HrFxRefreshRequest,
  HrFxRefreshResult,
  HrManualRateCreate,
  HrManualRateResult,
  HrMonthSummary,
  HrMonthView,
  Period,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { type App, type Core, tenant } from "../../core";
import { orgResource, type PermissionService } from "../organization";
import { requireHrManager, userOf, withHrLens } from "./access";
import { queueMonthRebuild, requestBuild } from "./build";
import { buildMonthWorkbook, exportableMonth, exportDisposition, XLSX_CONTENT_TYPE } from "./export";
import { latestRate, recordManualRate, refreshRate } from "./fx-store";
import { listMonths, monthView } from "./month-view";
import { readHrSettingsRow } from "./settings";

/** 07.21 (PD-13, T-07.21-13-04): month exports a manager may take per minute. */
export const HR_EXPORTS_PER_MINUTE = 10;

/**
 * Phase 07.19 (D-09, D-27, PD-11, PD-17; ADR-0054): the month routes. Managers only: `hr.read` first (the module's deny
 * included), then `hr.manage` decided for the request, then the HR lens for the work. The confirm itself is the
 * `hr.month_confirm` approval, decided on its card or through `POST /approvals/:id/decision` (one audited path).
 */
export function registerHrMonthRoutes(app: App, core: Core, perms: PermissionService): void {
  const tags = ["hr"];
  const user = { config: { authz: "user" as const }, onRequest: core.identity.requireUser };

  const asManager = <T>(req: FastifyRequest, fn: (tx: Tx) => Promise<T>): Promise<T> =>
    core.db.withTenant(tenant(req), async (tx) => {
      await perms.assertCan(req, tx, "hr.read", orgResource());
      await requireHrManager(perms, req, tx);
      return withHrLens(tx, perms, userOf(req), () => fn(tx));
    });

  // Build now (PD-11): queues the one builder, the `hr.month_build` job; 202 with the month it will build.
  app.post(
    "/hr/months/build",
    { ...user, schema: { tags, body: HrBuildRequest, response: { 202: HrBuildAccepted } } },
    async (req, reply) => {
      const out = await asManager(req, (tx) => requestBuild(core, tx, req.body.period));
      reply.code(202);
      return out;
    },
  );

  // The months (D-09, D-31): newest first, then one month as the panel shows it (the stored output, never recomputed).
  app.get(
    "/hr/months",
    { ...user, schema: { tags, response: { 200: z.array(HrMonthSummary) } } },
    async (req) => asManager(req, (tx) => listMonths(tx)),
  );
  app.get(
    "/hr/months/:period",
    {
      ...user,
      schema: { tags, params: z.strictObject({ period: Period }), response: { 200: HrMonthView } },
    },
    async (req) => asManager(req, (tx) => monthView(tx, req.params.period)),
  );

  // Export (07.21, D-26, PD-13): the month as a workbook built from stored data, managers only, never cached, audited
  // with ids only, 10 a minute per user (checked after requireUser, so the key is the user).
  const exportLimit = app.rateLimit({
    max: HR_EXPORTS_PER_MINUTE,
    timeWindow: "1 minute",
    keyGenerator: (req: FastifyRequest) => `hr-export:${req.auth?.userId ?? req.ip}`,
  });
  app.get(
    "/hr/months/:period/export.xlsx",
    { ...user, preHandler: exportLimit, schema: { tags, params: z.strictObject({ period: Period }) } },
    async (req, reply) => {
      const period = req.params.period;
      const file = await asManager(req, async (tx) => {
        const month = await exportableMonth(tx, period);
        const bytes = await buildMonthWorkbook(tx, month);
        await core.audit.record(tx, {
          action: "hr.month_exported",
          resourceType: "hr_month",
          resourceId: month.id,
          metadata: { monthId: month.id, period: month.period },
        });
        return bytes;
      });
      return reply
        .header("content-type", XLSX_CONTENT_TYPE)
        .header("content-disposition", exportDisposition(period))
        .header("x-content-type-options", "nosniff")
        .header("cache-control", "no-store")
        .send(file);
    },
  );

  // FX (07.19-11; D-07, D-12, PD-03): every member with hr.read reads the rate in use of a pair; managers enter a
  // manual rate (https evidence; a route's month is rebuilt) or read a route's source now. Nothing is ever guessed.
  app.get(
    "/hr/fx/latest",
    { ...user, schema: { tags, querystring: HrFxLatestQuery, response: { 200: HrFxRate } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        await perms.assertCan(req, tx, "hr.read", orgResource());
        return latestRate(tx, req.query);
      }),
  );
  app.post(
    "/hr/fx/manual",
    { ...user, schema: { tags, body: HrManualRateCreate, response: { 200: HrManualRateResult } } },
    async (req) =>
      asManager(req, (tx) =>
        recordManualRate(core, tx, {
          userId: userOf(req),
          body: req.body,
          rebuild: (period) => queueMonthRebuild(core, tx, period),
        }),
      ),
  );
  app.post(
    "/hr/fx/refresh",
    { ...user, schema: { tags, body: HrFxRefreshRequest, response: { 200: HrFxRefreshResult } } },
    async (req) =>
      asManager(req, async (tx) => {
        const settings = await readHrSettingsRow(tx);
        return refreshRate(core, tx, {
          routeId: req.body.routeId,
          deviationPercent: settings?.fxDeviationPercent ?? "5",
        });
      }),
  );
}
