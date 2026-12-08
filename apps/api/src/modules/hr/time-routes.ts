import { HrClockRequest, HrClockView } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import { type App, type Core, tenant } from "../../core";
import { HttpError } from "../../lib/errors";
import { orgResource, type PermissionService } from "../organization";
import { userOf } from "./access";
import { clockView, databaseNow, ownClockPerson, recordClock } from "./clock";

/** PD-07: taps a member may make in a minute. */
export const HR_CLOCK_TAPS_PER_MINUTE = 30;

/**
 * Phase 07.20 (D-01, D-34; PD-05 … PD-07; ADR-0055): the clock routes. Both are a signed-in member's and first assert
 * `hr.read` (the HR module's deny included), then act on the caller's OWN HR person only, read as the caller (never
 * under the HR lens: a manager clocks only for themselves). `GET /hr/clock` answers 200 `{ available: false, reason }`
 * rather than 404 for anyone without a clock, so the rail stays silent (PD-26). `POST /hr/clock` is one tap, limited
 * to 30 a minute per user (PD-07), serialized and idempotent in `clock.ts` (PD-05, PD-06).
 */
export function registerHrTimeRoutes(app: App, core: Core, perms: PermissionService): void {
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
