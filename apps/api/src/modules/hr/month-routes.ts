import { HrBuildAccepted, HrBuildRequest, HrMonthSummary, HrMonthView, Period } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { type App, type Core, tenant } from "../../core";
import { orgResource, type PermissionService } from "../organization";
import { requireHrManager, userOf, withHrLens } from "./access";
import { requestBuild } from "./build";
import { listMonths, monthView } from "./month-view";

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
}
