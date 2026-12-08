import {
  HrClockRequest,
  HrClockView,
  HrCorrectionCreate,
  HrMyTime,
  HrMyTimeQuery,
  HrTimeCorrection,
  HrTimeDayQuery,
  HrTimeDayView,
  HrTimeWeek,
  HrTimeWeekQuery,
  IdParams,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import { type App, type Core, tenant } from "../../core";
import { HttpError, notFound } from "../../lib/errors";
import type { ApprovalService } from "../approval";
import { orgResource, type PermissionService } from "../organization";
import { decideHr, managerOnly, requireHrManager, userOf, withHrLens } from "./access";
import { clockView, databaseNow, ownClockPerson, recordClock } from "./clock";
import {
  cancelCorrection,
  correctAsManager,
  correctOwnDay,
  isOwnPersonId,
  loadTimePerson,
  ownTimePerson,
  type TimePerson,
  toCorrection,
} from "./corrections";
import { dayView, myTime } from "./time-day";
import { weekView } from "./time-week";

/** PD-07: taps a member may make in a minute. */
export const HR_CLOCK_TAPS_PER_MINUTE = 30;

/** PD-07: corrections a member may submit in a minute. */
export const HR_CORRECTIONS_PER_MINUTE = 20;

const noRecord = () => notFound("You have no HR record in this workspace", "no_record");
const personNotFound = () => notFound("Person not found", "person_not_found");

/**
 * Phase 07.20 (D-01, D-34; PD-05 … PD-07; ADR-0055): the clock routes. Both are a signed-in member's and first assert
 * `hr.read` (the HR module's deny included), then act on the caller's OWN HR person only, read as the caller (never
 * under the HR lens: a manager clocks only for themselves). `GET /hr/clock` answers 200 `{ available: false, reason }`
 * rather than 404 for anyone without a clock, so the rail stays silent (PD-26). `POST /hr/clock` is one tap, limited
 * to 30 a minute per user (PD-07), serialized and idempotent in `clock.ts` (PD-05, PD-06).
 */
export function registerHrTimeRoutes(
  app: App,
  core: Core,
  perms: PermissionService,
  approvals: Pick<ApprovalService, "closeGone">,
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
  const tapLimit = app.rateLimit({
    max: HR_CLOCK_TAPS_PER_MINUTE,
    timeWindow: "1 minute",
    keyGenerator: (req: FastifyRequest) => `hr-clock:${req.auth?.userId ?? req.ip}`,
  });

  /**
   * PD-27, T-07.20-06-05: one person's time as the caller may read it. The caller's own record (no `personId`, or their
   * own) reads as themselves; anyone else only for a holder of `hr.manage`, under the HR lens; otherwise 404, exactly
   * like a missing person.
   */
  const asTimeReader = async <T>(
    tx: Tx,
    req: FastifyRequest,
    personId: string | undefined,
    fn: (person: TimePerson) => Promise<T>,
  ): Promise<T> => {
    const userId = userOf(req);
    const own = await ownTimePerson(tx, userId);
    if (personId === undefined || isOwnPersonId(personId, own)) {
      if (!own) throw noRecord();
      return fn(own);
    }
    if (!(await decideHr(tx, perms, userId, "hr.manage"))) throw personNotFound();
    return withHrLens(tx, perms, userId, async () => {
      const person = await loadTimePerson(tx, personId);
      if (!person) throw personNotFound();
      return fn(person);
    });
  };

  // PD-07: corrections and absences, 20 a minute per user.
  const correctLimit = app.rateLimit({
    max: HR_CORRECTIONS_PER_MINUTE,
    timeWindow: "1 minute",
    keyGenerator: (req: FastifyRequest) => `hr-correct:${req.auth?.userId ?? req.ip}`,
  });

  app.get(
    "/hr/time/day",
    { ...user, schema: { tags, querystring: HrTimeDayQuery, response: { 200: HrTimeDayView } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return withHr(req, (tx) =>
        asTimeReader(tx, req, req.query.personId, (person) =>
          dayView(tx, person, req.query.date, { canCorrect: true }),
        ),
      );
    },
  );

  // D-33: My time, the caller's own only (a manager reads someone's day through /hr/time/day).
  app.get(
    "/hr/time/mine",
    { ...user, schema: { tags, querystring: HrMyTimeQuery, response: { 200: HrMyTime } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return withHr(req, (tx) =>
        asTimeReader(tx, req, undefined, (person) => myTime(tx, person, req.query.weekOf)),
      );
    },
  );

  // D-33, T-07.20-16-01: the managers' team week, every cell derived on the server under the HR lens; members 403.
  app.get(
    "/hr/time/week",
    { ...user, schema: { tags, querystring: HrTimeWeekQuery, response: { 200: HrTimeWeek } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return withHr(req, async (tx) => {
        await requireHrManager(perms, req, tx);
        return withHrLens(tx, perms, userOf(req), async () => weekView(tx, req.query, await databaseNow(tx)));
      });
    },
  );

  // D-21, PD-09: a correction of the caller's own day (the submit is their confirmation); another person's day is a
  // manager's (applied at once, the person told).
  app.post(
    "/hr/time/corrections",
    {
      ...user,
      preHandler: correctLimit,
      schema: { tags, body: HrCorrectionCreate, response: { 200: HrTimeCorrection } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return withHr(req, async (tx) => {
        const userId = userOf(req);
        const own = await ownTimePerson(tx, userId);
        const { personId, ...body } = req.body;
        if (personId === undefined || isOwnPersonId(personId, own)) {
          if (!own) throw noRecord();
          const row = await correctOwnDay(core, tx, own, userId, body);
          return toCorrection(tx, row, own.zone);
        }
        if (!(await decideHr(tx, perms, userId, "hr.manage"))) throw managerOnly();
        return withHrLens(tx, perms, userId, async () => {
          const { row, person } = await correctAsManager(core, tx, userId, personId, body);
          return toCorrection(tx, row, person.zone);
        });
      });
    },
  );

  // PD-08: the person withdraws their own pending correction; its open request closes as gone.
  app.post(
    "/hr/time/corrections/:id/cancel",
    {
      ...user,
      preHandler: correctLimit,
      schema: { tags, params: IdParams, response: { 200: HrTimeCorrection } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return withHr(req, async (tx) => {
        const { row, person } = await cancelCorrection(core, approvals, tx, userOf(req), req.params.id);
        return toCorrection(tx, row, person.zone);
      });
    },
  );

  app.get("/hr/clock", { ...user, schema: { tags, response: { 200: HrClockView } } }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    return withHr(req, async (tx) => {
      const now = await databaseNow(tx);
      const own = await ownClockPerson(tx, userOf(req), now);
      return own.ok ? clockView(tx, own, now) : { available: false as const, reason: own.reason };
    });
  });

  app.post(
    "/hr/clock",
    { ...user, preHandler: tapLimit, schema: { tags, body: HrClockRequest, response: { 200: HrClockView } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return withHr(req, async (tx) => {
        const own = await ownClockPerson(tx, userOf(req), await databaseNow(tx));
        if (!own.ok) throw new HttpError(409, "clock_unavailable", "You have no clock in this workspace");
        return recordClock(core, tx, own, req.body);
      });
    },
  );
}
