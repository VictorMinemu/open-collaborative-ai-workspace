import { randomUUID } from "node:crypto";
import {
  AdaptiveActivationDecision,
  AdaptiveActivationPreview,
  AdaptiveActivationRequest,
  AdaptiveCandidate,
  AdaptiveCandidates,
  AdaptiveConsent,
  AdaptiveDisclosure,
  AdaptiveEnrollmentRequest,
  AdaptiveList,
  AdaptiveNomination,
  AdaptiveOptions,
  AdaptiveOutcomes,
  AdaptiveReport,
  AdaptiveStatus,
  AdaptiveUndo,
  AdaptiveUndoActivation,
  Id,
  IdParams,
  Ok,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { type App, authOf, type Core, tenant } from "../../core";
import { auditedChange, reviewEvent, reviewRateLimit } from "../../lib/delegation-boundary";
import { reportAdaptiveFailure } from "../approval";
import { privatePerson } from "../identity";
import { orgResource, type PermissionService, userResource } from "../organization";
import { activateAdaptiveRule, adaptivePreview } from "./adaptive-activation";
import {
  acceptDisclosure,
  adaptiveEnrollment,
  endAdaptiveRule,
  invitationList,
  nominateLookup,
  withdrawInvitation,
} from "./adaptive-enrollment";
import { inventoryChoices } from "./adaptive-identity";
import { adaptiveList, adaptiveOutcomes } from "./adaptive-view";

export function registerAdaptiveRoutes(app: App, core: Core, perms: PermissionService) {
  const preview = reviewRateLimit(app, "preview"),
    confirm = reviewRateLimit(app, "confirm");
  const tags = ["approvals"];
  const base = { config: { authz: "user" as const }, preHandler: core.identity.requireUser, bodyLimit: 4096 };
  const account = async (req: FastifyRequest, tx: Tx) => {
    const { userId } = authOf(req);
    await perms.assertCan(req, tx, "account.manage", userResource(userId, userId));
  };
  for (const admin of [false, true]) {
    app.get(
      admin ? "/adaptive/review/rules" : "/adaptive",
      { ...base, schema: { tags, response: { 200: AdaptiveList } } },
      async (req, reply) => {
        reply.header("Cache-Control", "private, no-store");
        const { userId } = await privatePerson(core, req);
        return core.db.withTenant(tenant(req), async (tx) => {
          await account(req, tx);
          if (admin) await perms.assertCan(req, tx, "tool_approval.manage", orgResource());
          return adaptiveList(core, tx, userId, admin);
        });
      },
    );
  }
  app.get(
    "/adaptive/outcomes",
    {
      ...base,
      schema: { tags, querystring: z.strictObject({ ruleId: Id }), response: { 200: AdaptiveOutcomes } },
    },
    async (req, reply) => {
      reply.header("Cache-Control", "private, no-store");
      const { userId } = await privatePerson(core, req);
      return core.db.withTenant(tenant(req), async (tx) => {
        await account(req, tx);
        return adaptiveOutcomes(tx, userId, req.query.ruleId);
      });
    },
  );
  app.get(
    "/adaptive/options",
    {
      ...base,
      schema: { tags, querystring: z.strictObject({ agentId: Id }), response: { 200: AdaptiveOptions } },
    },
    async (req, reply) => {
      reply.header("Cache-Control", "private, no-store");
      const { userId } = await privatePerson(core, req);
      return core.db.withTenant(tenant(req), async (tx) => {
        await account(req, tx);
        const options = await inventoryChoices(core, tx, { requesterId: userId, agentId: req.query.agentId });
        return { items: options.map((v) => v.public) };
      });
    },
  );
  for (const admin of [false, true]) {
    app.get(
      admin ? "/adaptive/review" : "/adaptive/nominations",
      { ...base, schema: { tags, response: { 200: AdaptiveCandidates } } },
      async (req, reply) => {
        reply.header("cache-control", "private, no-store");
        const { userId } = await privatePerson(core, req);
        return core.db.withTenant(tenant(req), async (tx) => {
          await account(req, tx);
          if (admin) await perms.assertCan(req, tx, "tool_approval.manage", orgResource());
          return invitationList(core, tx, admin, userId);
        });
      },
    );
  }
  app.post(
    "/adaptive/nominate",
    { ...base, schema: { tags, body: AdaptiveNomination, response: { 200: AdaptiveCandidate } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const { userId } = await privatePerson(core, req),
        resourceId = randomUUID();
      return auditedChange(
        core,
        tenant(req),
        reviewEvent("adaptive.enroll", { resourceId, requesterId: userId, agentId: req.body.agentId }),
        async (tx) => {
          await preview(req);
          await account(req, tx);
          return nominateLookup(core, tx, userId, req.body, resourceId);
        },
      );
    },
  );
  app.post(
    "/adaptive/withdraw",
    { ...base, schema: { tags, body: IdParams, response: { 200: Ok } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const { userId } = await privatePerson(core, req);
      return auditedChange(
        core,
        tenant(req),
        reviewEvent("adaptive.revoke", { resourceId: req.body.id, requesterId: userId }),
        async (tx) => {
          await account(req, tx);
          return withdrawInvitation(core, tx, userId, req.body.id);
        },
      );
    },
  );
  app.post(
    "/adaptive/enroll",
    { ...base, schema: { tags, body: AdaptiveEnrollmentRequest, response: { 200: AdaptiveDisclosure } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const { userId } = await privatePerson(core, req);
      return auditedChange(
        core,
        tenant(req),
        reviewEvent("adaptive.enroll", { resourceId: req.body.nominationId, reviewerId: userId }),
        async (tx) => {
          await confirm(req);
          await perms.assertCan(req, tx, "tool_approval.manage", orgResource());
          return adaptiveEnrollment(core, tx, req, req.body);
        },
      );
    },
  );
  app.post(
    "/adaptive/consent",
    { ...base, schema: { tags, body: AdaptiveConsent, response: { 200: AdaptiveDisclosure } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const { userId } = await privatePerson(core, req);
      return auditedChange(
        core,
        tenant(req),
        reviewEvent("adaptive.enroll", { resourceId: req.body.ruleId, requesterId: userId }),
        async (tx) => {
          await confirm(req);
          await account(req, tx);
          return acceptDisclosure(core, tx, req.body);
        },
      );
    },
  );
  app.post(
    "/adaptive/activate/preview",
    {
      ...base,
      schema: { tags, body: AdaptiveActivationRequest, response: { 200: AdaptiveActivationPreview } },
    },
    async (req, reply) => {
      reply.header("Cache-Control", "private, no-store");
      const { userId } = await privatePerson(core, req);
      return auditedChange(
        core,
        tenant(req),
        reviewEvent("adaptive.preview", { resourceId: req.body.ruleId, reviewerId: userId }),
        async (tx) => {
          await preview(req);
          await account(req, tx);
          await perms.assertCan(req, tx, "tool_approval.manage", orgResource());
          return adaptivePreview(core, tx, req.body);
        },
      );
    },
  );
  app.post(
    "/adaptive/activate",
    { ...base, schema: { tags, body: AdaptiveActivationDecision, response: { 200: AdaptiveStatus } } },
    async (req, reply) => {
      reply.header("Cache-Control", "private, no-store");
      const { userId } = await privatePerson(core, req);
      return auditedChange(
        core,
        tenant(req),
        reviewEvent("adaptive.activate", { resourceId: req.body.ruleId, reviewerId: userId }),
        async (tx) => {
          await confirm(req);
          await account(req, tx);
          await perms.assertCan(req, tx, "tool_approval.manage", orgResource());
          return activateAdaptiveRule(core, tx, req, req.body);
        },
      );
    },
  );
  app.post(
    "/adaptive/report",
    { ...base, schema: { tags, body: AdaptiveReport, response: { 200: Ok } } },
    async (req, reply) => {
      reply.header("Cache-Control", "private, no-store");
      const { userId } = await privatePerson(core, req);
      return auditedChange(
        core,
        tenant(req),
        reviewEvent("adaptive.report", { resourceId: req.body.occurrenceId, requesterId: userId }),
        async (tx) => {
          await account(req, tx);
          return reportAdaptiveFailure(core, tx, req.body);
        },
      );
    },
  );
  app.post(
    "/adaptive/undo",
    { ...base, schema: { tags, body: AdaptiveUndoActivation, response: { 200: Ok } } },
    async (req, reply) => {
      reply.header("Cache-Control", "private, no-store");
      const { userId } = await privatePerson(core, req);
      return auditedChange(
        core,
        tenant(req),
        reviewEvent("adaptive.revoke", { resourceId: req.body.activationId, requesterId: userId }),
        async (tx) => {
          await account(req, tx);
          return endAdaptiveRule(core, tx, req.body);
        },
      );
    },
  );
  app.post(
    "/adaptive/end",
    { ...base, schema: { tags, body: AdaptiveUndo, response: { 200: Ok } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const { userId } = await privatePerson(core, req);
      return auditedChange(
        core,
        tenant(req),
        reviewEvent("adaptive.revoke", { resourceId: req.body.ruleId, requesterId: userId }),
        async (tx) => {
          await account(req, tx);
          return endAdaptiveRule(core, tx, req.body);
        },
      );
    },
  );
}
