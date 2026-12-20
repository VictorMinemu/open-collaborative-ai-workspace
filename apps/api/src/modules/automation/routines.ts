import {
  AutomationTargetKind,
  backgroundText,
  CreateAutomationRequest,
  MODEL_PER_AUTOMATION_ENABLED,
  ROUTINE_TEMPLATES,
  type RoutineEnrollment,
  type RoutineList,
  type RoutineTemplate,
  type RoutineView,
  type UpdateAutomationRequest,
} from "@ocw/contracts";
import { approvalRequests, automationDrafts, routineBindings as B, type Tx, tenantOf } from "@ocw/db";
import { and, eq, gt, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { backgroundRequest } from "../../lib/background-request";
import { badRequest, conflict, notFound } from "../../lib/errors";
import { findAgent, personalModels } from "../agent";
import type { PermissionService } from "../organization";
import { type AutomationActor, canCreate, decideTarget } from "./access";
import { checkAutomationModel } from "./model";
import { routineSchedule } from "./routine-schedule";
import type { AutomationService } from "./service";

export type RoutineDeps = { core: Core; perms: PermissionService; service: AutomationService };
type Binding = typeof B.$inferSelect;
const stale = () => conflict("This routine changed. Review it again.");
const privateTarget = { kind: "dm" } as const;
const invalid = () => badRequest("Review the private schedule and instructions for this routine.");
async function context(tx: Tx, { core, perms }: RoutineDeps, actor: AutomationActor, agentId: string) {
  if (!(await canCreate(perms, tx, actor))) throw notFound();
  const target = await decideTarget(tx, perms, { agentId, userId: actor.userId, target: privateTarget });
  if (!target.ok || !target.personal) throw notFound();
  const agent = await findAgent(tx, agentId);
  if (!agent || agent.ownerUserId !== actor.userId || agent.scope !== "personal") throw notFound();
  const models = (await personalModels(core, tx)).map(({ provider, modelId }) => ({ provider, modelId }));
  const model = models.find((m) => m.provider === agent.modelProvider && m.modelId === agent.modelId) ?? null;
  return { model, models, modelPerAutomation: MODEL_PER_AUTOMATION_ENABLED };
}

async function pending(tx: Tx, b: Binding) {
  if (!b.pendingApprovalId) return null;
  const [r] = await tx
    .select({ id: approvalRequests.id })
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.id, b.pendingApprovalId),
        eq(approvalRequests.status, "pending"),
        gt(approvalRequests.expiresAt, sql`now()`),
        eq(approvalRequests.kind, "automation.create"),
        eq(approvalRequests.requestedForUserId, b.userId),
        eq(approvalRequests.requestedByAgentId, b.agentId),
      ),
    );
  return r?.id ?? null;
}

/** A proposal, a racing second save and a direct enrollment all take the
 * same lock. Denied and expired drafts free their slot on the next request. */
export async function routineSlotFree(tx: Tx, agentId: string, templateId: RoutineTemplate) {
  const { organizationId, userId } = tenantOf(tx);
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`routine:${organizationId}:${userId}:${agentId}:${templateId}`},0))`,
  );
  const [b] = await tx
    .select()
    .from(B)
    .where(and(eq(B.agentId, agentId), eq(B.templateId, templateId)))
    .for("update");
  if (!b) return true;
  if (b.automationId || (await pending(tx, b))) return false;
  await tx.delete(B).where(eq(B.id, b.id));
  return true;
}

export async function listRoutines(
  tx: Tx,
  deps: RoutineDeps,
  actor: AutomationActor,
  agentId: string,
): Promise<RoutineList> {
  const settings = await context(tx, deps, actor, agentId);
  const bindings = await tx.select().from(B).where(eq(B.agentId, agentId));
  const items: RoutineView[] = [];
  for (const { id: templateId } of ROUTINE_TEMPLATES) {
    const b = bindings.find((x) => x.templateId === templateId);
    const automation = b?.automationId ? await deps.service.get(tx, actor, b.automationId) : null;
    items.push({
      templateId,
      automation,
      ...(b?.automationId ? { sourceScope: b.sourceScope, notifyDone: b.notifyDone } : {}),
      pendingApprovalId: b ? await pending(tx, b) : null,
    });
  }
  return { ...settings, items };
}

export async function enrollRoutine(
  tx: Tx,
  deps: RoutineDeps,
  actor: AutomationActor,
  agentId: string,
  templateId: RoutineTemplate,
  input: RoutineEnrollment,
): Promise<RoutineView> {
  const { model, models, modelPerAutomation } = await context(tx, deps, actor, agentId);
  const request = await backgroundRequest(tx, input.requestId, "routine", { agentId, templateId, input });
  if (request.previous) {
    const [b] = await tx
      .select()
      .from(B)
      .where(and(eq(B.requestId, input.requestId), eq(B.automationId, request.previous)));
    if (!b?.automationId) throw stale();
    return {
      templateId,
      automation: await deps.service.get(tx, actor, b.automationId),
      sourceScope: b.sourceScope,
      notifyDone: b.notifyDone,
      pendingApprovalId: null,
    };
  }
  if (!(await routineSlotFree(tx, agentId, templateId))) throw stale();
  if (
    input.model
      ? !modelPerAutomation ||
        !models.some((m) => m.provider === input.model?.provider && m.modelId === input.model.modelId)
      : !model
  )
    throw badRequest("Choose a model available to this agent.", "model_not_allowed");
  const caps = await deps.service.caps(tx);
  let reviewed: ReturnType<typeof routineSchedule>;
  try {
    reviewed = routineSchedule(templateId, input.timeZone, new Date(), input.cron, caps.minScheduleMinutes);
  } catch {
    throw invalid();
  }
  const { automation } = await deps.service.create(
    tx,
    actor,
    CreateAutomationRequest.parse({
      agentId,
      name: reviewed.template.name,
      instructions: input.instructions,
      trigger: { kind: "schedule", schedule: reviewed.schedule },
      target: privateTarget,
      dmDelivery: input.delivery ?? "new_chat",
      ...(input.model ? { model: input.model } : {}),
      maxRunsPerDay: Math.min(24, caps.maxRunsPerDayCap),
    }),
  );
  await tx.insert(B).values({
    organizationId: tenantOf(tx).organizationId,
    userId: actor.userId,
    agentId,
    templateId,
    requestId: input.requestId,
    automationId: automation.id,
    sourceScope: input.sourceScope ?? "workspace",
    notifyDone: input.notifyDone ?? false,
  });
  await request.save(automation.id);
  return {
    templateId,
    automation,
    pendingApprovalId: null,
    sourceScope: input.sourceScope ?? "workspace",
    notifyDone: input.notifyDone ?? false,
  };
}

/** A routine stays with the same owner, agent, private destination and source scope even in the general editor. */
export async function checkRoutineEdit(tx: Tx, id: string, input: UpdateAutomationRequest) {
  const [row] = await tx.select({ agentId: B.agentId }).from(B).where(eq(B.automationId, id));
  if (!row) return;
  if (
    (input.agentId && input.agentId !== row.agentId) ||
    (input.target && input.target.kind !== AutomationTargetKind.enum.dm) ||
    (input.trigger && (input.trigger.kind !== "schedule" || !("cron" in input.trigger.schedule))) ||
    input.fanOut?.enabled ||
    input.escalation?.length ||
    input.inbound ||
    (input.instructions !== undefined && !backgroundText(4000, true).safeParse(input.instructions).success)
  )
    throw invalid();
}

/** Check the stored draft, including an editor save via fromApprovalId.
 * Old, unrelated drafts never acquire a new template or authority. */
export async function reviewedRoutine(
  tx: Tx,
  core: Core,
  approvalId: string,
  input: CreateAutomationRequest,
) {
  const [d] = await tx
    .select({ agentId: automationDrafts.agentId, templateId: automationDrafts.routineTemplate })
    .from(approvalRequests)
    .innerJoin(automationDrafts, eq(automationDrafts.id, approvalRequests.resourceId))
    .where(and(eq(approvalRequests.id, approvalId), eq(approvalRequests.kind, "automation.create")));
  if (!d?.templateId) return null;
  const [b] = await tx.select().from(B).where(eq(B.pendingApprovalId, approvalId)).for("update");
  if (!b || b.agentId !== d.agentId || b.templateId !== d.templateId) throw stale();
  if (
    input.agentId !== b.agentId ||
    input.target.kind !== AutomationTargetKind.enum.dm ||
    (input.dmDelivery ?? "new_chat") !== "new_chat" ||
    (input.actionKind ?? "agent_turn") !== "agent_turn" ||
    input.trigger.kind !== "schedule" ||
    !("cron" in input.trigger.schedule) ||
    input.trigger.schedule.endsOn ||
    input.fanOut?.enabled ||
    input.escalation?.length ||
    input.inbound ||
    !backgroundText(4000, true).safeParse(input.instructions).success
  )
    throw invalid();
  if (!input.model && !(await defaultAllowed(tx, core, b.agentId, b.userId)))
    throw badRequest("This agent's model is unavailable.", "model_not_allowed");
  return b;
}

async function defaultAllowed(tx: Tx, core: Core, agentId: string, userId: string) {
  const agent = await findAgent(tx, agentId);
  if (agent?.scope !== "personal" || agent.ownerUserId !== userId) return false;
  return (
    await checkAutomationModel(core, tx, {
      agentId,
      model: { provider: agent.modelProvider, modelId: agent.modelId },
    })
  ).ok;
}
export async function routineDefaultAllowed(tx: Tx, core: Core, automationId: string) {
  const [b] = await tx.select().from(B).where(eq(B.automationId, automationId));
  return !b || (await defaultAllowed(tx, core, b.agentId, b.userId));
}
export async function bindReviewedRoutine(tx: Tx, b: Binding, automationId: string) {
  const [saved] = await tx
    .update(B)
    .set({ pendingApprovalId: null, automationId, version: b.version + 1 })
    .where(and(eq(B.id, b.id), eq(B.version, b.version)))
    .returning({ id: B.id });
  if (!saved) throw stale();
}
