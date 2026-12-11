import { IdParams, OnboardingActionRequest, OnboardingState } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import { type App, authOf, type Core, tenant } from "../../core";
import { notFound } from "../../lib/errors";
import { AuthzDeniedError, agentResource, type PermissionService } from "../organization";
import { onboardingAction, onboardingStateOf } from "./onboarding";
import { agentFacts, findAgent } from "./service";

/**
 * Phase 07.26 (D-01, D-02, D-11, D-13, D-44, D-60; AGS4-01): the onboarding interview's person-facing side.
 *
 * - `registerOnboardingRoutes`: under `/api/v1`, the owner's view of their agent's interview (`GET
 *   /agents/:id/onboarding`) and its actions (`POST`: start from the offer, decline it, skip a running interview),
 *   owner-only. The `/perfil` restart is typed in a chat (agent/onboarding.ts `restartOnCommand`), not a route.
 * - `registerOnboardingJobs`: the `onboarding.sweep` job that closes interviews left idle.
 */

/** Missing, deleted, someone else's (an admin's view included), another organization's or a team bot: all alike. */
const AGENT_NOT_FOUND = "Agent not found";

/**
 * The caller's own live personal agent `agentId`, or the one 404 (ADR-0010: the route never tells whether the agent
 * exists). Then the resolver decides the caller may use it (`bot.read`, module rules), as if it were switched on: its
 * interview is readable while it is off.
 */
async function ownPersonalAgent(
  req: FastifyRequest,
  tx: Tx,
  perms: PermissionService,
  agentId: string,
): Promise<{ id: string }> {
  const me = authOf(req).userId;
  const row = await findAgent(tx, agentId);
  if (row?.scope !== "personal" || row.ownerUserId !== me) throw notFound(AGENT_NOT_FOUND);
  try {
    await perms.assertCan(req, tx, "bot.read", agentResource({ ...agentFacts(row), disabled: false }, me), {
      hideAs404: true,
    });
  } catch (err) {
    if (err instanceof AuthzDeniedError && err.hidden) throw notFound(AGENT_NOT_FOUND);
    throw err;
  }
  return row;
}

export function registerOnboardingRoutes(app: App, core: Core, deps: { perms: PermissionService }): void {
  const { perms } = deps;
  const tags = ["agent"];
  const user = { config: { authz: "user" as const }, preHandler: core.identity.requireUser };

  app.get(
    "/agents/:id/onboarding",
    { ...user, schema: { tags, params: IdParams, response: { 200: OnboardingState } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), async (tx) => {
        const agent = await ownPersonalAgent(req, tx, perms, req.params.id);
        return onboardingStateOf(tx, { agentId: agent.id, ownerUserId: authOf(req).userId });
      });
    },
  );

  app.post(
    "/agents/:id/onboarding",
    {
      ...user,
      schema: { tags, params: IdParams, body: OnboardingActionRequest, response: { 200: OnboardingState } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), async (tx) => {
        const agent = await ownPersonalAgent(req, tx, perms, req.params.id);
        return onboardingAction(tx, core, {
          agentId: agent.id,
          ownerUserId: authOf(req).userId,
          action: req.body.action,
          locale: req.body.locale ?? null,
        });
      });
    },
  );
}

export function registerOnboardingJobs(core: Core): void {
  // Filled by 07.26-22 Task 2 (the idle sweep).
  void core;
}
