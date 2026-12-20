import { randomUUID } from "node:crypto";
import {
  ConfirmDelegation,
  DelegationMandate,
  DelegationMandates,
  IdParams,
  RequestDelegation,
  RevokeDelegation,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import { type App, authOf, type Core, tenant } from "../../core";
import { auditedChange, reviewEvent, reviewRateLimit } from "../../lib/delegation-boundary";
import { privatePerson } from "../identity";
import {
  invalidateDelegationEpochs,
  type OrganizationDeps,
  type PermissionService,
  userResource,
} from "../organization";
import { decideMandate, listMandates, requestMandate } from "./mandates";

export function registerMandateRoutes(
  app: App,
  core: Core,
  perms: PermissionService,
  approvals: OrganizationDeps["approvals"],
) {
  const preview = reviewRateLimit(app, "preview"),
    confirm = reviewRateLimit(app, "confirm");
  const auth = core.identity.requireUser;
  const base = { config: { authz: "user" as const }, preHandler: auth, bodyLimit: 4096 };
  const schema = { tags: ["delegation"], response: { 200: DelegationMandate } };
  async function account(req: FastifyRequest, tx: Tx) {
    const { userId } = authOf(req);
    await perms.assertCan(req, tx, "account.manage", userResource(userId, userId));
  }
  for (const admin of [false, true]) {
    app.get(
      admin ? "/delegations/review" : "/delegations",
      { ...base, schema: { tags: schema.tags, response: { 200: DelegationMandates } } },
      async (req, reply) => {
        reply.header("cache-control", "no-store");
        await privatePerson(core, req);
        return core.db.withTenant(tenant(req), async (tx) => {
          await account(req, tx);
          if (admin) await perms.assertCan(req, tx, "rule.manage");
          return listMandates(tx, admin);
        });
      },
    );
  }
  app.post(
    "/delegations",
    { ...base, schema: { ...schema, body: RequestDelegation } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const { userId } = await privatePerson(core, req),
        resourceId = randomUUID();
      return auditedChange(
        core,
        tenant(req),
        reviewEvent("delegation.request", { resourceId, requesterId: userId, agentId: req.body.agentId }),
        async (tx) => {
          await preview(req);
          await account(req, tx);
          return requestMandate(core, tx, req, req.body, resourceId);
        },
      );
    },
  );
  for (const operation of ["confirm", "decline", "revoke"] as const) {
    app.post(
      `/delegations/:id/${operation}`,
      {
        ...base,
        schema: {
          ...schema,
          params: IdParams,
          body: operation === "confirm" ? ConfirmDelegation : RevokeDelegation,
        },
      },
      async (req, reply) => {
        reply.header("cache-control", "no-store");
        const { userId } = await privatePerson(core, req);
        const resourceId = req.params.id;
        const record = reviewEvent(operation === "confirm" ? "delegation.confirm" : "delegation.revoke", {
          resourceId,
          reviewerId: userId,
          revision: req.body.revision,
        });
        return auditedChange(core, tenant(req), record, async (tx) => {
          await account(req, tx);
          if (operation === "confirm") await confirm(req);
          const result = await decideMandate(core, tx, req, { operation, id: resourceId, ...req.body });
          if (operation !== "confirm") await invalidateDelegationEpochs(tx, approvals);
          return result;
        });
      },
    );
  }
}
