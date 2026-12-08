import { HrAbsence, HrAbsenceCreate, HrMyAbsences, HrMyAbsencesQuery } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import { type App, type Core, tenant } from "../../core";
import { notFound } from "../../lib/errors";
import type { ApprovalService } from "../approval";
import { orgResource, type PermissionService } from "../organization";
import { myAbsences, requestAbsence, toAbsence } from "./absences";
import { userOf } from "./access";
import { ownTimePerson } from "./corrections";

/** PD-07: absence writes a member may make in a minute. */
export const HR_ABSENCE_WRITES_PER_MINUTE = 20;

const noRecord = () => notFound("You have no HR record in this workspace", "no_record");

/**
 * Phase 07.20 (D-28, D-29, D-30, D-41, PD-07, PD-11 … PD-17, PD-27; ADR-0055): the time-off routes. Every route is a
 * signed-in member's and first asserts `hr.read` (the HR module's deny included). A person reads and requests their
 * own time off as themselves (RLS shows them only theirs); managers' routes decide `hr.manage` and run under the HR
 * lens. Writes are limited to 20 a minute per user (PD-07). Decisions go through `POST /api/v1/approvals/:id/decision`.
 */
export function registerHrAbsenceRoutes(
  app: App,
  core: Core,
  perms: PermissionService,
  _deps: { approvals: ApprovalService },
): void {
  const tags = ["hr"];
  const user = {
    config: { authz: "user" as const },
    onRequest: core.identity.requireUser,
  };

  /** One tenant transaction with `hr.read` asserted first (as `routes.ts`'s `withHr`). */
  const withHr = <T>(req: FastifyRequest, fn: (tx: Tx) => Promise<T>): Promise<T> =>
    core.db.withTenant(tenant(req), async (tx) => {
      await perms.assertCan(req, tx, "hr.read", orgResource());
      return fn(tx);
    });

  // PD-07: checked after requireUser, so the key is the user.
  const writeLimit = app.rateLimit({
    max: HR_ABSENCE_WRITES_PER_MINUTE,
    timeWindow: "1 minute",
    keyGenerator: (req: FastifyRequest) => `hr-absence:${req.auth?.userId ?? req.ip}`,
  });

  // D-29, D-33: the caller's own balances and time off of a balance year.
  app.get(
    "/hr/absences/mine",
    { ...user, schema: { tags, querystring: HrMyAbsencesQuery, response: { 200: HrMyAbsences } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return withHr(req, async (tx) => {
        const own = await ownTimePerson(tx, userOf(req));
        if (!own) throw noRecord();
        return myAbsences(tx, own, req.query.year);
      });
    },
  );

  // D-28, PD-11: the caller's own request (requested, sent to the managers).
  app.post(
    "/hr/absences",
    {
      ...user,
      preHandler: writeLimit,
      schema: { tags, body: HrAbsenceCreate, response: { 200: HrAbsence } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return withHr(req, async (tx) => {
        const userId = userOf(req);
        const own = await ownTimePerson(tx, userId);
        const { personId: _personId, ...body } = req.body;
        if (!own) throw noRecord();
        const row = await requestAbsence(core, tx, userId, own, body);
        return toAbsence(tx, row);
      });
    },
  );
}
