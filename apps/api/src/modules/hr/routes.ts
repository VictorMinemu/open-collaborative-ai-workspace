import {
  HrAccess,
  HrAdjustment,
  HrAdjustmentCreate,
  HrGroup,
  HrGroupCreate,
  HrGroupPatch,
  HrHistory,
  HrInputsParams,
  HrInputsPut,
  HrLog,
  HrManagers,
  HrMe,
  HrMonthlyInputs,
  HrPayRoute,
  HrPayRouteCreate,
  HrPayRoutePatch,
  HrPerson,
  HrPersonCreate,
  HrPersonGroupsPut,
  HrPersonListItem,
  HrPersonPatch,
  HrRaiseRule,
  HrRaiseRuleCreate,
  HrRaiseRuleQuery,
  HrSettings,
  HrSettingsPatch,
  HrSetupRequest,
  HrTerms,
  HrTermsCreate,
  HrWorkersChannelCreate,
  HrWorkersChannelCreated,
  IdParams,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { type App, authOf, type Core, tenant } from "../../core";
import { notFound } from "../../lib/errors";
import { orgResource, type PermissionService } from "../organization";
import { decideHr, hrAccess, requireHrManager, userOf, withHrLens } from "./access";
import { addAdjustment } from "./adjustments";
import { createGroup, listGroups, patchGroup } from "./groups";
import { personHistory, personLog } from "./history";
import { assertInvoiceFileReadable, putInputs, readInputs } from "./inputs";
import { addManager, listManagers, removeManager } from "./managers";
import { hrMe } from "./me";
import { createPayRoute, listPayRoutes, patchPayRoute } from "./pay-routes";
import { createPerson, findPerson, getPerson, patchPerson, requirePerson, setPersonGroups } from "./people";
import { listPeopleWithTerms } from "./people-list";
import { registerHrProfileRoutes } from "./profile-routes";
import { registerHrProgressRoutes } from "./progress-routes";
import { addRaiseRule, disableRaiseRule, listEffectiveRules } from "./rules";
import { readHrSettings, writeHrSettings } from "./settings";
import { setupHr } from "./setup";
import { appendTerms, listTerms } from "./terms";
import { createWorkersChannel } from "./workers-channel";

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

  // HR managers (D-25, D-37): HR managers read the list; only rule.manage holders (admins) add or remove someone.
  app.get("/hr/managers", { ...user, schema: { tags, response: { 200: HrManagers } } }, async (req) =>
    withHr(req, async (tx) => {
      await requireHrManager(perms, req, tx);
      return listManagers(tx, perms);
    }),
  );
  app.put(
    "/hr/managers/:id",
    { ...user, schema: { tags, params: IdParams, response: { 200: HrManagers } } },
    async (req) => withHr(req, (tx) => addManager(core, perms, req, tx, req.params.id)),
  );
  app.delete(
    "/hr/managers/:id",
    { ...user, schema: { tags, params: IdParams, response: { 200: HrManagers } } },
    async (req) => withHr(req, (tx) => removeManager(core, perms, req, tx, req.params.id)),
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
        return setupHr(core, tx, { userId: auth.userId, sessionId: auth.sessionId }, req.body, {
          perms,
          req,
        });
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

  // 07.20 (D-05, D-27, PD-22): a new public workers channel with the HR agent in it, for a manager who may also create
  // channels (the resolver's channel.create, decided in `createWorkersChannel`). Rate-limited like other config writes.
  app.post(
    "/hr/workers-channel",
    {
      ...user,
      config: { ...user.config, rateLimit: { max: 10, timeWindow: "1 minute" } },
      schema: { tags, body: HrWorkersChannelCreate, response: { 200: HrWorkersChannelCreated } },
    },
    async (req) => asManager(req, (tx) => createWorkersChannel(core, perms, tx, req, req.body.name)),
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
  app.get(
    "/hr/people",
    { ...user, schema: { tags, response: { 200: z.array(HrPersonListItem) } } },
    async (req) => asManager(req, (tx) => listPeopleWithTerms(tx)),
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
    async (req) => asManager(req, (tx) => patchPerson(core, tx, req.params.id, req.body, userOf(req))),
  );
  app.put(
    "/hr/people/:id/groups",
    { ...user, schema: { tags, params: IdParams, body: HrPersonGroupsPut, response: { 200: HrPerson } } },
    async (req) =>
      asManager(req, (tx) => setPersonGroups(core, tx, req.params.id, req.body.groupIds, userOf(req))),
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

  // Raise rules (PD-04): append-only. A person's effective rules are read by managers and the person; a group's (or
  // every rule) by managers only.
  app.get(
    "/hr/raise-rules",
    { ...user, schema: { tags, querystring: HrRaiseRuleQuery, response: { 200: z.array(HrRaiseRule) } } },
    async (req) => {
      const { personId, groupId } = req.query;
      if (personId) return asReader(req, personId, (tx) => listEffectiveRules(tx, { personId }));
      return asManager(req, (tx) => listEffectiveRules(tx, groupId ? { groupId } : {}));
    },
  );
  app.post(
    "/hr/raise-rules",
    { ...user, schema: { tags, body: HrRaiseRuleCreate, response: { 200: HrRaiseRule } } },
    async (req) => asManager(req, (tx) => addRaiseRule(core, tx, req.body, userOf(req))),
  );
  app.post(
    "/hr/raise-rules/:id/disable",
    { ...user, schema: { tags, params: IdParams, response: { 200: HrRaiseRule } } },
    async (req) => asManager(req, (tx) => disableRaiseRule(core, tx, req.params.id, userOf(req))),
  );

  // Monthly inputs (D-22, D-06): one row per person and open month; the person reads their own.
  app.get(
    "/hr/people/:id/inputs/:period",
    { ...user, schema: { tags, params: HrInputsParams, response: { 200: HrMonthlyInputs } } },
    async (req) =>
      asReader(req, req.params.id, async (tx) => {
        const person = await requirePerson(tx, req.params.id);
        return readInputs(tx, person.id, req.params.period);
      }),
  );
  app.put(
    "/hr/people/:id/inputs/:period",
    {
      ...user,
      schema: { tags, params: HrInputsParams, body: HrInputsPut, response: { 200: HrMonthlyInputs } },
    },
    async (req) =>
      asManager(req, async (tx) => {
        const person = await requirePerson(tx, req.params.id);
        await assertInvoiceFileReadable(core, tx, {
          userId: userOf(req),
          personId: person.id,
          period: req.params.period,
          attachmentId: req.body.invoice?.attachmentId ?? null,
        });
        return putInputs(core, tx, person.id, req.params.period, req.body, userOf(req));
      }),
  );

  // Adjustments (D-08, D-27): agreed ledger lines for an open month; a closed month is corrected in a later one.
  app.post(
    "/hr/people/:id/adjustments",
    {
      ...user,
      schema: { tags, params: IdParams, body: HrAdjustmentCreate, response: { 200: HrAdjustment } },
    },
    async (req) =>
      asManager(req, async (tx) => {
        const person = await requirePerson(tx, req.params.id);
        return addAdjustment(core, tx, person.id, req.body, { userId: userOf(req) });
      }),
  );

  // History (manager or the person) and log (managers), both from the HR tables (spec §13).
  app.get(
    "/hr/people/:id/history",
    { ...user, schema: { tags, params: IdParams, response: { 200: HrHistory } } },
    async (req) =>
      asReader(req, req.params.id, async (tx) =>
        personHistory(tx, (await requirePerson(tx, req.params.id)).id),
      ),
  );
  app.get(
    "/hr/people/:id/log",
    { ...user, schema: { tags, params: IdParams, response: { 200: HrLog } } },
    async (req) => asManager(req, async (tx) => personLog(tx, (await requirePerson(tx, req.params.id)).id)),
  );

  // 07.19-14 (D-05, D-38, D-39): the money after Confirm: problems, progress, the operator's list and reopen.
  registerHrProgressRoutes(app, core, perms);

  // 07.21 (D-21, D-22, PD-07, PD-08): profiles, the person's own and the managers'.
  registerHrProfileRoutes(app, core, perms);
}
