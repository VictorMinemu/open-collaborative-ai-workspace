import {
  Automation,
  AutomationCancelResponse,
  AutomationList,
  AutomationListQuery,
  AutomationOptions,
  AutomationRunList,
  AutomationRunListQuery,
  AutomationTargetOptions,
  AutomationTargetOptionsQuery,
  CreateAutomationRequest,
  CreateAutomationResponse,
  Id,
  IdParams,
  RunAutomationResponse,
  ScheduledList,
  ScheduledListQuery,
  ScheduledToolChoices,
  SchedulePreviewRequest,
  SchedulePreviewResponse,
  UpdateAutomationRequest,
} from "@ocw/contracts";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { type App, authOf, type Core, tenant } from "../../core";
import { HttpError } from "../../lib/errors";
import type { PermissionService } from "../organization";
import { type AutomationActor, canCreate } from "./access";
import { registerRoutineRoutes } from "./routine-routes";
import { cancelAutomation, listScheduled } from "./scheduled";
import type { AutomationService } from "./service";

const tags = ["automations"];

const AgentParams = z.object({ agentId: Id });

const actorOf = (req: FastifyRequest): AutomationActor => ({ userId: authOf(req).userId, req });

/**
 * REST of automations (`/api/v1`, `authz: "user"`): every handler opens the caller's tenant transaction and lets the
 * service decide through the resolver (the strict authz guard sees each decision on the request).
 */
export function registerAutomationRoutes(
  app: App,
  core: Core,
  service: AutomationService,
  perms: PermissionService,
) {
  const user = { config: { authz: "user" as const }, preHandler: [core.identity.requireUser] };
  const scheduled = { core, perms, service };
  registerRoutineRoutes(app, scheduled);

  app.get(
    "/automations",
    { ...user, schema: { tags, querystring: AutomationListQuery, response: { 200: AutomationList } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), (tx) => service.list(tx, actorOf(req), req.query));
    },
  );

  app.get(
    "/automations/tool-choices",
    { ...user, schema: { tags, querystring: AgentParams, response: { 200: ScheduledToolChoices } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), (tx) =>
        service.toolChoices(tx, actorOf(req), req.query.agentId),
      );
    },
  );

  app.post(
    "/automations",
    {
      ...user,
      schema: { tags, body: CreateAutomationRequest, response: { 201: CreateAutomationResponse } },
    },
    async (req, reply) => {
      const created = await core.db.withTenant(tenant(req), (tx) =>
        service.create(tx, actorOf(req), req.body),
      );
      return reply.code(201).send(created);
    },
  );

  // The preview is the save's own schedule check (R13); creating rights decide who may ask.
  app.post(
    "/automations/schedule-preview",
    {
      ...user,
      schema: { tags, body: SchedulePreviewRequest, response: { 200: SchedulePreviewResponse } },
    },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        if (!(await canCreate(perms, tx, actorOf(req)))) {
          throw new HttpError(403, "not_allowed", "You can't create automations. Ask an admin.");
        }
        return service.preview(tx, req.body);
      }),
  );

  app.get(
    "/automations/:id",
    { ...user, schema: { tags, params: IdParams, response: { 200: Automation } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), (tx) => service.get(tx, actorOf(req), req.params.id));
    },
  );

  app.get(
    "/automations/options",
    { ...user, schema: { tags, response: { 200: AutomationOptions } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), (tx) => service.options(tx, actorOf(req)));
    },
  );

  app.get(
    "/automations/target-options",
    {
      ...user,
      schema: { tags, querystring: AutomationTargetOptionsQuery, response: { 200: AutomationTargetOptions } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), (tx) =>
        service.targetOptions(tx, actorOf(req), req.query.agentId),
      );
    },
  );

  app.patch(
    "/automations/:id",
    {
      ...user,
      schema: {
        tags,
        params: IdParams,
        body: UpdateAutomationRequest,
        response: { 200: CreateAutomationResponse },
      },
    },
    async (req) =>
      core.db.withTenant(tenant(req), (tx) => service.update(tx, actorOf(req), req.params.id, req.body)),
  );

  app.delete("/automations/:id", { ...user, schema: { tags, params: IdParams } }, async (req, reply) => {
    await core.db.withTenant(tenant(req), (tx) => service.remove(tx, actorOf(req), req.params.id));
    return reply.code(204).send();
  });

  app.post(
    "/automations/:id/pause",
    { ...user, schema: { tags, params: IdParams, response: { 200: Automation } } },
    async (req) => core.db.withTenant(tenant(req), (tx) => service.pause(tx, actorOf(req), req.params.id)),
  );

  app.post(
    "/automations/:id/resume",
    { ...user, schema: { tags, params: IdParams, response: { 200: Automation } } },
    async (req) => core.db.withTenant(tenant(req), (tx) => service.resume(tx, actorOf(req), req.params.id)),
  );

  app.post(
    "/automations/:id/run",
    { ...user, schema: { tags, params: IdParams, response: { 202: RunAutomationResponse } } },
    async (req, reply) => {
      const run = await core.db.withTenant(tenant(req), (tx) =>
        service.runNow(tx, actorOf(req), req.params.id),
      );
      return reply.code(202).send(run);
    },
  );

  // 07.24 (D-20): the Scheduled page of one agent, the caller's own items only.
  app.get(
    "/agents/:agentId/scheduled",
    {
      ...user,
      schema: {
        tags,
        params: AgentParams,
        querystring: ScheduledListQuery,
        response: { 200: ScheduledList },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), (tx) =>
        listScheduled(scheduled, tx, actorOf(req), req.params.agentId, req.query.tab),
      );
    },
  );

  // 07.24 (D-26): the person it runs as ends it; it stays listed under Done.
  app.post(
    "/automations/:id/cancel",
    { ...user, schema: { tags, params: IdParams, response: { 200: AutomationCancelResponse } } },
    async (req) =>
      core.db.withTenant(tenant(req), (tx) => cancelAutomation(scheduled, tx, actorOf(req), req.params.id)),
  );

  app.get(
    "/automations/:id/runs",
    {
      ...user,
      schema: {
        tags,
        params: IdParams,
        querystring: AutomationRunListQuery,
        response: { 200: AutomationRunList },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), (tx) =>
        service.runs(tx, actorOf(req), req.params.id, req.query),
      );
    },
  );
}
