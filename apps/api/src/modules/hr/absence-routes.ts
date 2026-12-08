import {
  HrAbsence,
  HrAbsenceCreate,
  HrAbsenceList,
  HrAbsenceListQuery,
  HrAbsencePolicy,
  HrAbsencePolicyList,
  HrAbsencePolicyPut,
  HrAbsencePreview,
  HrAbsenceType,
  HrAbsenceTypeCreate,
  HrAbsenceTypeList,
  HrAbsenceTypeParams,
  HrAbsenceTypePatch,
  HrMyAbsences,
  HrMyAbsencesQuery,
  IdParams,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import { type App, type Core, tenant } from "../../core";
import { notFound } from "../../lib/errors";
import type { ApprovalService } from "../approval";
import { orgResource, type PermissionService } from "../organization";
import {
  absenceTypes,
  createAbsenceType,
  listPolicies,
  patchAbsenceType,
  putPolicy,
} from "./absence-policies";
import {
  cancelAbsence,
  listAbsences,
  myAbsences,
  previewAbsence,
  recordAbsence,
  requestAbsence,
  toAbsence,
} from "./absences";
import { decideHr, managerOnly, requireHrManager, userOf, withHrLens } from "./access";
import { loadTimePerson, ownTimePerson, type TimePerson } from "./corrections";

/** PD-07: absence writes a member may make in a minute. */
export const HR_ABSENCE_WRITES_PER_MINUTE = 20;

const noRecord = () => notFound("You have no HR record in this workspace", "no_record");
const personNotFound = () => notFound("Person not found", "person_not_found");

/**
 * Phase 07.20 (D-28, D-29, D-30, D-41, PD-07, PD-11 … PD-17, PD-27; ADR-0055): the time-off routes. Every route is a
 * signed-in member's and first asserts `hr.read` (the HR module's deny included). A person reads, previews, requests
 * and cancels their own time off as themselves (RLS shows them only theirs); naming someone else needs `hr.manage` and
 * runs under the HR lens (403 `manager_only` otherwise). Types and policies are read by every member and written by
 * managers. Writes are limited to 20 a minute per user (PD-07). Decisions go through `POST
 * /api/v1/approvals/:id/decision`.
 */
export function registerHrAbsenceRoutes(
  app: App,
  core: Core,
  perms: PermissionService,
  deps: { approvals: ApprovalService },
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

  /** A manager action: `hr.manage` decided for the request, then the HR lens for the work. */
  const asManager = <T>(req: FastifyRequest, fn: (tx: Tx) => Promise<T>): Promise<T> =>
    withHr(req, async (tx) => {
      await requireHrManager(perms, req, tx);
      return withHrLens(tx, perms, userOf(req), () => fn(tx));
    });

  /**
   * PD-27: the person a time-off body names. Omitted or the caller's own id → `own(person)` as themselves; anyone else
   * → `other(person)` under the HR lens for a holder of `hr.manage`, else 403 `manager_only`.
   */
  const forPerson = async <T>(
    tx: Tx,
    req: FastifyRequest,
    personId: string | undefined,
    own: (person: TimePerson) => Promise<T>,
    other: (person: TimePerson) => Promise<T>,
  ): Promise<T> => {
    const userId = userOf(req);
    const mine = await ownTimePerson(tx, userId);
    if (personId === undefined || mine?.id === personId.toLowerCase()) {
      if (!mine) throw noRecord();
      return own(mine);
    }
    if (!(await decideHr(tx, perms, userId, "hr.manage"))) throw managerOnly();
    return withHrLens(tx, perms, userId, async () => {
      const person = await loadTimePerson(tx, personId);
      if (!person) throw personNotFound();
      // A manager's own record named by id in another form is still their own request (D-28: never self-approved).
      return person.userId === userId ? own(person) : other(person);
    });
  };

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

  // D-33, PD-27: the managers' list of requests.
  app.get(
    "/hr/absences",
    { ...user, schema: { tags, querystring: HrAbsenceListQuery, response: { 200: HrAbsenceList } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return asManager(req, (tx) => listAbsences(tx, req.query));
    },
  );

  // D-28, PD-11: the caller's own request (requested, sent to the managers); a manager naming someone records it
  // (approved at once, the person told).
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
        const { personId, ...body } = req.body;
        return forPerson(
          tx,
          req,
          personId,
          async (own) => toAbsence(tx, await requestAbsence(core, tx, userId, own, body)),
          async (person) => toAbsence(tx, await recordAbsence(core, tx, userId, person, body)),
        );
      });
    },
  );

  // D-29, PD-15: what a request would take; writes nothing.
  app.post(
    "/hr/absences/preview",
    {
      ...user,
      preHandler: writeLimit,
      schema: { tags, body: HrAbsenceCreate, response: { 200: HrAbsencePreview } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return withHr(req, (tx) => {
        const { personId, ...body } = req.body;
        const preview = (person: TimePerson) => previewAbsence(tx, person, body);
        return forPerson(tx, req, personId, preview, preview);
      });
    },
  );

  // PD-11: the person cancels their own pending request; a manager an approved one.
  app.post(
    "/hr/absences/:id/cancel",
    { ...user, preHandler: writeLimit, schema: { tags, params: IdParams, response: { 200: HrAbsence } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return withHr(req, async (tx) => {
        const userId = userOf(req);
        const row = await cancelAbsence(core, deps.approvals, perms, tx, userId, req.params.id);
        // The cancelled row reads as the caller (their own) or under the lens (a manager's cancel).
        const read = () => toAbsence(tx, row);
        return (await decideHr(tx, perms, userId, "hr.manage"))
          ? withHrLens(tx, perms, userId, read)
          : read();
      });
    },
  );

  // PD-12: the types (built-ins first; archived ones carry archivedAt), every member's.
  app.get(
    "/hr/absence-types",
    { ...user, schema: { tags, response: { 200: HrAbsenceTypeList } } },
    async (req) => withHr(req, (tx) => absenceTypes(tx, { archived: true })),
  );

  app.post(
    "/hr/absence-types",
    {
      ...user,
      preHandler: writeLimit,
      schema: { tags, body: HrAbsenceTypeCreate, response: { 200: HrAbsenceType } },
    },
    async (req) => asManager(req, (tx) => createAbsenceType(core, tx, req.body)),
  );

  app.patch(
    "/hr/absence-types/:key",
    {
      ...user,
      preHandler: writeLimit,
      schema: {
        tags,
        params: HrAbsenceTypeParams,
        body: HrAbsenceTypePatch,
        response: { 200: HrAbsenceType },
      },
    },
    async (req) => asManager(req, (tx) => patchAbsenceType(core, tx, req.params.key, req.body)),
  );

  // D-41, PD-13: the policies, every member's to read (the balance and the request dialog show them).
  app.get(
    "/hr/absence-policies",
    { ...user, schema: { tags, response: { 200: HrAbsencePolicyList } } },
    async (req) => withHr(req, (tx) => listPolicies(tx)),
  );

  app.put(
    "/hr/absence-policies",
    {
      ...user,
      preHandler: writeLimit,
      schema: { tags, body: HrAbsencePolicyPut, response: { 200: HrAbsencePolicy } },
    },
    async (req) => asManager(req, (tx) => putPolicy(core, tx, userOf(req), req.body)),
  );
}
