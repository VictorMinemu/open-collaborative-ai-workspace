import { HrProfilePut, HrProfileView, IdParams } from "@ocw/contracts";
import { hrPeople, type Tx } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { type App, type Core, tenant } from "../../core";
import { notFound } from "../../lib/errors";
import { orgResource, type PermissionService } from "../organization";
import { requireHrManager, userOf, withHrLens } from "./access";
import { readProfileView, saveProfile } from "./profile";

/** PD-07: profile saves a member may make in a minute (the own and the managers' routes share it). */
export const HR_PROFILE_WRITES_PER_MINUTE = 20;

const noRecord = () => notFound("You have no HR record in this workspace", "no_record");

/**
 * Phase 07.21 (D-21, D-22, PD-07, PD-08; ADR-0056): the profile routes. Every route is a signed-in member's and first
 * asserts `hr.read`. `/hr/me/profile` is the caller's OWN person, resolved from the session (never from a body or a
 * path id) and read as themselves (their row policies); a save there is their confirmation (`via panel`).
 * `/hr/people/:id/profile` is a manager's (403 `manager_only` otherwise), under the HR lens; an edit there is a
 * confirmed version `via manager` the person sees in their history. Answers are never cached (personal data).
 */
export function registerHrProfileRoutes(app: App, core: Core, perms: PermissionService): void {
  const tags = ["hr"];
  const user = {
    config: { authz: "user" as const },
    onRequest: core.identity.requireUser,
  };

  const withHr = <T>(req: FastifyRequest, fn: (tx: Tx) => Promise<T>): Promise<T> =>
    core.db.withTenant(tenant(req), async (tx) => {
      await perms.assertCan(req, tx, "hr.read", orgResource());
      return fn(tx);
    });

  const asManager = <T>(req: FastifyRequest, fn: (tx: Tx) => Promise<T>): Promise<T> =>
    withHr(req, async (tx) => {
      await requireHrManager(perms, req, tx);
      return withHrLens(tx, perms, userOf(req), () => fn(tx));
    });

  // PD-07: checked after requireUser, so the key is the user.
  const writeLimit = app.rateLimit({
    max: HR_PROFILE_WRITES_PER_MINUTE,
    timeWindow: "1 minute",
    keyGenerator: (req: FastifyRequest) => `hr-profile:${req.auth?.userId ?? req.ip}`,
  });

  /** The caller's own person (RLS: a member reads only the person linked to their account). 404 `no_record`. */
  const ownPersonId = async (tx: Tx, userId: string): Promise<string> => {
    const [row] = await tx
      .select({ id: hrPeople.id })
      .from(hrPeople)
      .where(eq(hrPeople.userId, userId))
      .limit(1);
    if (!row) throw noRecord();
    return row.id;
  };

  app.get(
    "/hr/me/profile",
    { ...user, schema: { tags, response: { 200: HrProfileView } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return withHr(req, async (tx) => {
        const userId = userOf(req);
        const personId = await ownPersonId(tx, userId);
        return readProfileView(tx, { personId, viewerUserId: userId, isManager: false });
      });
    },
  );

  app.put(
    "/hr/me/profile",
    {
      ...user,
      preHandler: writeLimit,
      schema: { tags, body: HrProfilePut, response: { 200: HrProfileView } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return withHr(req, async (tx) => {
        const userId = userOf(req);
        const personId = await ownPersonId(tx, userId);
        await saveProfile(tx, core, {
          personId,
          values: req.body.values,
          via: "panel",
          byUserId: userId,
          baseVersionId: req.body.baseVersionId,
        });
        return readProfileView(tx, { personId, viewerUserId: userId, isManager: false });
      });
    },
  );

  app.get(
    "/hr/people/:id/profile",
    { ...user, schema: { tags, params: IdParams, response: { 200: HrProfileView } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return asManager(req, (tx) =>
        readProfileView(tx, { personId: req.params.id, viewerUserId: userOf(req), isManager: true }),
      );
    },
  );

  app.put(
    "/hr/people/:id/profile",
    {
      ...user,
      preHandler: writeLimit,
      schema: { tags, params: IdParams, body: HrProfilePut, response: { 200: HrProfileView } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return asManager(req, async (tx) => {
        const userId = userOf(req);
        await saveProfile(tx, core, {
          personId: req.params.id,
          values: req.body.values,
          via: "manager",
          byUserId: userId,
          baseVersionId: req.body.baseVersionId,
        });
        return readProfileView(tx, { personId: req.params.id, viewerUserId: userId, isManager: true });
      });
    },
  );
}
