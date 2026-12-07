import {
  HrAccess,
  HrGroup,
  HrGroupCreate,
  HrGroupPatch,
  HrMe,
  HrPayRoute,
  HrPayRouteCreate,
  HrPayRoutePatch,
  HrPerson,
  HrPersonCreate,
  HrPersonGroupsPut,
  HrPersonPatch,
  HrSettings,
  HrSettingsPatch,
  HrSetupRequest,
  HrTerms,
  HrTermsCreate,
  IdParams,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { type App, authOf, type Core, tenant } from "../../core";
import { notFound } from "../../lib/errors";
import { orgResource, type PermissionService } from "../organization";
import { decideHr, hrAccess, requireHrManager, userOf, withHrLens } from "./access";
import { createGroup, listGroups, patchGroup } from "./groups";
import { hrMe } from "./me";
import { createPayRoute, listPayRoutes, patchPayRoute } from "./pay-routes";
import { createPerson, findPerson, getPerson, listPeople, patchPerson, setPersonGroups } from "./people";
import { readHrSettings, writeHrSettings } from "./settings";
import { setupHr } from "./setup";
import { appendTerms, listTerms } from "./terms";

/**
 * Phase 07.19 (D-02, D-03, D-24, D-25, D-40; ADR-0054): the HR REST routes. Every route is a signed-in member's
 * (`authz: "user"`) and first asserts `hr.read` (the HR module's deny included). Manager actions decide `hr.manage`
 * and run under the HR lens (`withHrLens`); everything else reads as the caller, so RLS shows a member only the person
 * linked to their own account. A row the caller may not read answers 404, exactly like a missing one.
 */
export function registerHrRoutes(app: App, core: Core, perms: PermissionService): void {
  const tags = ["hr"];
  const user = {
    config: { authz: "user" as const },
    onRequest: core.identity.requireUser,
  };

  /** One tenant transaction with `hr.read` asserted first. */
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
   * Reads one person's data as the caller: through the lens for a manager, as themselves otherwise (RLS). 404 when the
   * person is not visible.
   */
  const asReader = <T>(req: FastifyRequest, personId: string, fn: (tx: Tx) => Promise<T>): Promise<T> =>
    withHr(req, async (tx) => {
      const read = async () => {
        if (!(await findPerson(tx, personId))) throw notFound("Person not found", "person_not_found");
        return fn(tx);
      };
      const userId = userOf(req);
      return (await decideHr(tx, perms, userId, "hr.manage")) ? withHrLens(tx, perms, userId, read) : read();
    });

  app.get("/hr/access", { ...user, schema: { tags, response: { 200: HrAccess } } }, async (req) =>
    withHr(req, (tx) => hrAccess(tx, perms, userOf(req))),
  );

  // My HR (D-01): the caller's own record, always read as themselves (never under the lens).
  app.get("/hr/me", { ...user, schema: { tags, response: { 200: HrMe } } }, async (req) =>
    withHr(req, (tx) => hrMe(tx, userOf(req))),
  );

  // Setup (D-10, D-29, D-32): the HR agent on the best allowed model and, when asked, preset A. Managers only.
  app.post(
    "/hr/setup",
    { ...user, schema: { tags, body: HrSetupRequest, response: { 200: HrSettings } } },
    async (req) =>
      asManager(req, (tx) => {
        const auth = authOf(req);
        return setupHr(core, tx, { userId: auth.userId, sessionId: auth.sessionId }, req.body);
      }),
  );

  // Settings (D-24, D-28): managers read and change them.
  app.get("/hr/settings", { ...user, schema: { tags, response: { 200: HrSettings } } }, async (req) =>
    asManager(req, (tx) => readHrSettings(tx)),
  );
  app.patch(
    "/hr/settings",
    { ...user, schema: { tags, body: HrSettingsPatch, response: { 200: HrSettings } } },
    async (req) => asManager(req, (tx) => writeHrSettings(core, tx, req.body)),
  );

  // Pay routes (D-05, D-24): configuration every member with hr.read reads; managers create.
  app.get(
    "/hr/pay-routes",
    { ...user, schema: { tags, response: { 200: z.array(HrPayRoute) } } },
    async (req) => withHr(req, (tx) => listPayRoutes(tx)),
  );
  app.post(
    "/hr/pay-routes",
    { ...user, schema: { tags, body: HrPayRouteCreate, response: { 200: HrPayRoute } } },
    async (req) => asManager(req, (tx) => createPayRoute(core, tx, req.body)),
  );
  app.patch(
    "/hr/pay-routes/:id",
    { ...user, schema: { tags, params: IdParams, body: HrPayRoutePatch, response: { 200: HrPayRoute } } },
    async (req) => asManager(req, (tx) => patchPayRoute(core, tx, req.params.id, req.body)),
  );

  // Groups (D-04, D-24): configuration every member with hr.read reads; managers create and edit (archive, never
  // delete).
  app.get("/hr/groups", { ...user, schema: { tags, response: { 200: z.array(HrGroup) } } }, async (req) =>
    withHr(req, (tx) => listGroups(tx)),
  );
  app.post(
    "/hr/groups",
    { ...user, schema: { tags, body: HrGroupCreate, response: { 200: HrGroup } } },
    async (req) => asManager(req, (tx) => createGroup(core, tx, req.body)),
  );
  app.patch(
    "/hr/groups/:id",
    { ...user, schema: { tags, params: IdParams, body: HrGroupPatch, response: { 200: HrGroup } } },
    async (req) => asManager(req, (tx) => patchGroup(core, tx, req.params.id, req.body)),
  );

  // People (D-02, D-24): managers list and create; a member reads the person linked to them.
  app.get("/hr/people", { ...user, schema: { tags, response: { 200: z.array(HrPerson) } } }, async (req) =>
    asManager(req, (tx) => listPeople(tx)),
  );
  app.post(
    "/hr/people",
    { ...user, schema: { tags, body: HrPersonCreate, response: { 200: HrPerson } } },
    async (req) => asManager(req, (tx) => createPerson(core, tx, req.body, userOf(req))),
  );
  app.get(
    "/hr/people/:id",
    { ...user, schema: { tags, params: IdParams, response: { 200: HrPerson } } },
    async (req) =>
      asReader(req, req.params.id, async (tx) => {
        const person = await getPerson(tx, req.params.id);
        if (!person) throw notFound("Person not found", "person_not_found");
        return person;
      }),
  );
  app.patch(
    "/hr/people/:id",
    { ...user, schema: { tags, params: IdParams, body: HrPersonPatch, response: { 200: HrPerson } } },
    async (req) => asManager(req, (tx) => patchPerson(core, tx, req.params.id, req.body)),
  );
  app.put(
    "/hr/people/:id/groups",
    { ...user, schema: { tags, params: IdParams, body: HrPersonGroupsPut, response: { 200: HrPerson } } },
    async (req) => asManager(req, (tx) => setPersonGroups(core, tx, req.params.id, req.body.groupIds)),
  );

  // Terms (D-03): append-only; the person's member reads their own timeline.
  app.get(
    "/hr/people/:id/terms",
    { ...user, schema: { tags, params: IdParams, response: { 200: z.array(HrTerms) } } },
    async (req) => asReader(req, req.params.id, (tx) => listTerms(tx, req.params.id)),
  );
  app.post(
    "/hr/people/:id/terms",
    { ...user, schema: { tags, params: IdParams, body: HrTermsCreate, response: { 200: HrTerms } } },
    async (req) =>
      asManager(req, async (tx) => {
        if (!(await findPerson(tx, req.params.id))) throw notFound("Person not found", "person_not_found");
        return appendTerms(core, tx, req.params.id, req.body, { userId: userOf(req) });
      }),
  );
}
