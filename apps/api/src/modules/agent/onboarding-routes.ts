import {
  composeNoticeTitle,
  IdParams,
  ONBOARDING_INTERVIEW_REQUIRED,
  OnboardingActionRequest,
  OnboardingState,
} from "@ocw/contracts";
import { agentOnboarding, agents, type Tx } from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { type App, authOf, type Core, tenant } from "../../core";
import { conflict, notFound } from "../../lib/errors";
import { createNoticeWriter } from "../../lib/notices";
import { AuthzDeniedError, agentResource, type PermissionService } from "../organization";
import { auditSkipped, onboardingAction, onboardingStateOf, publishOnboarding } from "./onboarding";
import { agentFacts, findAgent } from "./service";

/**
 * Phase 07.26 (D-01, D-02, D-11, D-13, D-44, D-60; AGS4-01): the onboarding interview's person-facing side.
 *
 * - `registerOnboardingRoutes`: under `/api/v1`, the owner's view of their agent's interview (`GET
 *   /agents/:id/onboarding`) and its actions (`POST`: start from the offer, decline it), owner-only. The owner's skip of
 *   the first interview (no confirmed `PROFILE.md` yet) is refused with 409 `interview_required` and audited (Phase 35
 *   D-16, D-20); a re-run's skip still ends it. The `/perfil` restart is typed in a chat (agent/onboarding.ts
 *   `restartOnCommand`), not a route.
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
      // Ownership first: anyone else gets the one 404 before the action is read.
      const result = await core.db.withTenant(tenant(req), async (tx) => {
        const agent = await ownPersonalAgent(req, tx, perms, req.params.id);
        return onboardingAction(tx, core, {
          agentId: agent.id,
          ownerUserId: authOf(req).userId,
          action: req.body.action,
          locale: req.body.locale ?? null,
        });
      });
      // Thrown only after the transaction committed, so the refused skip's audit stays (D-16).
      if ("refused" in result) {
        throw conflict(
          "The interview cannot be skipped; it ends when the profile is saved",
          ONBOARDING_INTERVIEW_REQUIRED,
        );
      }
      return result.state;
    },
  );
}

/**
 * The hourly `onboarding.sweep` (D-03; empty payload): `app.expire_onboarding` turns every interview idle for
 * `ONBOARDING_LIMITS.idleDays` days `skipped` across organizations (SECURITY DEFINER: the tick has no tenant and the
 * owner-only policy hides every row from a user-less transaction) and answers ids only. Each row is then told to its
 * owner in the owner's own tenant transaction: one `onboarding.paused` notice saying how to resume (deduplicated per run),
 * the audit `onboarding.skipped { agentId, reason: "idle" }` and `onboarding.updated`. A row that fails is logged by ids
 * and the error's name only and the sweep goes on (its row stays skipped). Answers how many interviews were paused. No
 * name or text reaches a log, a job payload or an audit row.
 */
export async function runOnboardingSweep(
  core: Pick<Core, "db" | "log" | "realtime" | "notices" | "audit">,
  now: Date = new Date(),
): Promise<number> {
  const due = await core.db.pool.query<{
    organization_id: string;
    id: string;
    agent_id: string;
    owner_user_id: string;
    conversation_id: string | null;
  }>("select organization_id, id, agent_id, owner_user_id, conversation_id from app.expire_onboarding($1)", [
    now,
  ]);
  let paused = 0;
  for (const r of due.rows) {
    try {
      await core.db.withTenant({ organizationId: r.organization_id, userId: r.owner_user_id }, async (tx) => {
        const [row] = await tx
          .select({ runs: agentOnboarding.runs })
          .from(agentOnboarding)
          .where(eq(agentOnboarding.id, r.id))
          .limit(1);
        const [agent] = await tx
          .select({ name: agents.name })
          .from(agents)
          .where(and(eq(agents.id, r.agent_id), isNull(agents.deletedAt)))
          .limit(1);
        // A deleted agent's interview ends quietly: nothing to resume.
        if (row && agent) {
          const name = agent.name.replace(/\s+/g, " ").trim();
          await (core.notices ?? createNoticeWriter(core)).write(tx, {
            userId: r.owner_user_id,
            kind: "onboarding.paused",
            agentId: r.agent_id,
            title: composeNoticeTitle("onboarding.paused", { agent: name }),
            body: `Type /profile in your chat with ${name} to pick it up.`,
            link: r.conversation_id ? { kind: "conversation", conversationId: r.conversation_id } : null,
            sourceRef: r.conversation_id ? { type: "conversation", id: r.conversation_id } : null,
            dedupeKey: `onboarding.paused:${r.id}:${row.runs}`,
          });
        }
        await auditSkipped(tx, core, { agentId: r.agent_id, ownerUserId: r.owner_user_id, reason: "idle" });
        await publishOnboarding(tx, core, r.owner_user_id, r.agent_id);
      });
      paused++;
    } catch (err) {
      core.log.warn(
        { organizationId: r.organization_id, onboardingId: r.id, err: { name: (err as Error)?.name } },
        "onboarding sweep: pausing an interview failed",
      );
    }
  }
  return paused;
}

/** The `onboarding.sweep` tick, hourly at minute 17 (UTC); it runs only where workers are on. */
export function registerOnboardingJobs(core: Core): void {
  core.jobs.schedule("onboarding.sweep", "17 * * * *");
  core.jobs.work("onboarding.sweep", () => runOnboardingSweep(core).then(() => undefined));
}
