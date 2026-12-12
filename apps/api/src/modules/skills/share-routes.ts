import {
  CreateSkillRuleRequest,
  Id,
  IdParams,
  ShareSkillRequest,
  SkillGrantLevel,
  SkillGrantView,
  SkillOfferState,
  SkillRuleImpactView,
  SkillRuleView,
} from "@ocw/contracts";
import { z } from "zod";
import { type App, authOf, tenant } from "../../core";
import type { SkillsCtx } from "./index";
import {
  listSkillRules,
  parseRuleTarget,
  requireSkill,
  ruleImpact,
  stopRequiringSkill,
  updateSkillRule,
} from "./rules";
import { decideSkillOffer, listSkillGrants, shareSkill, unshareSkill, updateSkillGrant } from "./share";

const tags = ["skills"];

const GrantParams = z.strictObject({ id: Id, grantId: Id });
const OfferParams = z.strictObject({ skillId: Id });
const RuleParams = z.strictObject({ id: Id, ruleId: Id });
/** The impact route's query: `org` or `unit:<id>` (parsed by `parseRuleTarget`, else `skill_invalid`). */
const ImpactQuery = z.object({ target: z.string().max(100).optional() });
/** The version a rule keeps: `stable` or a seq of the skill. */
const UpdateSkillRuleRequest = z.strictObject({ version: CreateSkillRuleRequest.shape.version });
/** The recipient's offer after Install or Reject (R8): the skill and the offer's state. */
const SkillOfferDecision = z.strictObject({ skillId: Id, state: SkillOfferState });

/**
 * Sharing and Required [07.27-12] (D-18, D-19, D-20; UI-SPEC R8, R9). Every route needs a signed-in person with
 * `skill.use` (the skills module's entry grain, decided by the resolver per request); what the person may do with one
 * skill is then decided in its handler against the readable set and the maintainers (`share.ts`), in the person's own
 * tenant transaction. Answers are `no-store`; nothing here logs a title, a name or a description.
 *
 * R8:
 * - `GET /skills/:id/grants` → `SkillGrantView[]` (maintainers);
 * - `POST /skills/:id/grants` (`ShareSkillRequest`) → every grant of the skill after the share;
 * - `PATCH /skills/:id/grants/:grantId { level }` → the grant (owner only);
 * - `DELETE /skills/:id/grants/:grantId` → 204;
 * - `POST /skill-offers/:skillId/install` and `/reject` → `{ skillId, state }` (the recipient).
 *
 * R9 (`rules.ts`; `skill.enforce` decided by the resolver on each rule's target):
 * - `GET /skills/:id/rules` → `SkillRuleView[]`;
 * - `POST /skills/:id/rules` (`CreateSkillRuleRequest`) → the rule;
 * - `GET /skills/:id/rules/impact?target=org|unit:<id>` → `SkillRuleImpactView`;
 * - `PATCH /skills/:id/rules/:ruleId { version }` → the rule;
 * - `DELETE /skills/:id/rules/:ruleId` → 204.
 */
export function registerSkillShareRoutes(app: App, ctx: SkillsCtx): void {
  const { core, perms } = ctx;
  const deps = { core, perms };
  const user = {
    config: { authz: "user" as const },
    preHandler: [core.identity.requireUser, perms.requirePermission("skill.use")],
  };

  app.get(
    "/skills/:id/grants",
    { ...user, schema: { tags, params: IdParams, response: { 200: z.array(SkillGrantView) } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), (tx) =>
        listSkillGrants(deps, tx, { skillId: req.params.id, actorUserId: authOf(req).userId }),
      );
    },
  );

  app.post(
    "/skills/:id/grants",
    {
      ...user,
      logLevel: "info",
      schema: { tags, params: IdParams, body: ShareSkillRequest, response: { 200: z.array(SkillGrantView) } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), (tx) =>
        shareSkill(deps, tx, {
          skillId: req.params.id,
          actorUserId: authOf(req).userId,
          grants: req.body.grants,
        }),
      );
    },
  );

  app.patch(
    "/skills/:id/grants/:grantId",
    {
      ...user,
      logLevel: "info",
      schema: {
        tags,
        params: GrantParams,
        body: z.strictObject({ level: SkillGrantLevel }),
        response: { 200: SkillGrantView },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), (tx) =>
        updateSkillGrant(deps, tx, {
          skillId: req.params.id,
          grantId: req.params.grantId,
          actorUserId: authOf(req).userId,
          level: req.body.level,
        }),
      );
    },
  );

  app.delete(
    "/skills/:id/grants/:grantId",
    { ...user, logLevel: "info", schema: { tags, params: GrantParams } },
    async (req, reply) => {
      await core.db.withTenant(tenant(req), (tx) =>
        unshareSkill(deps, tx, {
          skillId: req.params.id,
          grantId: req.params.grantId,
          actorUserId: authOf(req).userId,
        }),
      );
      return reply.code(204).send();
    },
  );

  for (const outcome of ["install", "reject"] as const) {
    app.post(
      `/skill-offers/:skillId/${outcome}`,
      {
        ...user,
        logLevel: "info",
        schema: { tags, params: OfferParams, response: { 200: SkillOfferDecision } },
      },
      async (req, reply) => {
        reply.header("cache-control", "no-store");
        return core.db.withTenant(tenant(req), (tx) =>
          decideSkillOffer(tx, core, { skillId: req.params.skillId, userId: authOf(req).userId, outcome }),
        );
      },
    );
  }

  app.get(
    "/skills/:id/rules",
    { ...user, schema: { tags, params: IdParams, response: { 200: z.array(SkillRuleView) } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), (tx) =>
        listSkillRules(deps, req, tx, { skillId: req.params.id, actorUserId: authOf(req).userId }),
      );
    },
  );

  app.post(
    "/skills/:id/rules",
    {
      ...user,
      logLevel: "info",
      schema: { tags, params: IdParams, body: CreateSkillRuleRequest, response: { 200: SkillRuleView } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), (tx) =>
        requireSkill(deps, req, tx, {
          skillId: req.params.id,
          actorUserId: authOf(req).userId,
          body: req.body,
        }),
      );
    },
  );

  app.get(
    "/skills/:id/rules/impact",
    {
      ...user,
      schema: { tags, params: IdParams, querystring: ImpactQuery, response: { 200: SkillRuleImpactView } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const target = parseRuleTarget(req.query.target);
      return core.db.withTenant(tenant(req), (tx) =>
        ruleImpact(deps, req, tx, { skillId: req.params.id, actorUserId: authOf(req).userId, target }),
      );
    },
  );

  app.patch(
    "/skills/:id/rules/:ruleId",
    {
      ...user,
      logLevel: "info",
      schema: { tags, params: RuleParams, body: UpdateSkillRuleRequest, response: { 200: SkillRuleView } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), (tx) =>
        updateSkillRule(deps, req, tx, {
          skillId: req.params.id,
          ruleId: req.params.ruleId,
          actorUserId: authOf(req).userId,
          version: req.body.version,
        }),
      );
    },
  );

  app.delete(
    "/skills/:id/rules/:ruleId",
    { ...user, logLevel: "info", schema: { tags, params: RuleParams } },
    async (req, reply) => {
      await core.db.withTenant(tenant(req), (tx) =>
        stopRequiringSkill(deps, req, tx, {
          skillId: req.params.id,
          ruleId: req.params.ruleId,
          actorUserId: authOf(req).userId,
        }),
      );
      return reply.code(204).send();
    },
  );
}
