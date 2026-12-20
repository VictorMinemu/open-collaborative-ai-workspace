import { backgroundText, isDirectKind, type MissionCreate, MissionPlan } from "@ocw/contracts";
import {
  conversationMembers,
  conversations,
  messages,
  missionRevisions,
  missions,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import { backgroundRequest } from "../../lib/background-request";
import { canonicalHash } from "../../lib/canonical-json";
import { conflict, notFound } from "../../lib/errors";
import { agentFacts, findAgent, loadAgentUnit } from "../agent";
import { conversationAudience } from "../agent-channel";
import { loadTaskPolicy } from "../bot-capabilities";
import { BOT_TURN_KINDS, channelFacts, createConversationAccess } from "../chat";
import { agentResource, channelResource } from "../organization";
import type { BackgroundDeps } from "./access";

export type MissionRow = typeof missions.$inferSelect;
type Target = Pick<MissionRow, "organizationId" | "agentId" | "userId" | "conversationId" | "rootMessageId">;
type Audience = Awaited<ReturnType<typeof conversationAudience>>;
type Terms = Target & {
  id: string;
  revision: number;
  plan: MissionPlan;
  maxTurns: number;
  maxHours: number;
  audience: Audience;
};

/** Only explicit fields enter the hash. A row may also carry progress and decision state. */
export function missionHash(t: Terms) {
  const {
    organizationId,
    userId,
    agentId,
    conversationId,
    rootMessageId,
    id,
    revision,
    plan,
    maxTurns,
    maxHours,
  } = t;
  return canonicalHash({
    kind: "mission",
    organizationId,
    userId,
    agentId,
    conversationId,
    rootMessageId,
    id,
    revision,
    plan: MissionPlan.parse(plan),
    maxTurns,
    maxHours,
    audience: { unbounded: t.audience.unbounded, userIds: [...t.audience.userIds].sort() },
  });
}

export async function missionAgent(tx: Tx, { perms, req }: BackgroundDeps, agentId: string) {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) return null;
  const agent = await findAgent(tx, agentId);
  if (!agent || agent.status === "disabled") return null;
  const unit = await loadAgentUnit(tx, agent.unitId);
  const viewer = { kind: "user", userId } as const;
  const resource = agentResource(agentFacts(agent, unit?.path), userId);
  if (
    !(req
      ? await perms.can(req, tx, "bot.read", resource)
      : (await perms.decide(tx, viewer, "bot.read", resource)).allowed)
  )
    return null;
  return { organizationId, userId, agent, viewer };
}

/** A flat DM has no root. In channels the root must still exist in the selected
 * channel. Lock the conversation and memberships while making a decision so
 * a concurrent change to its audience cannot silently extend the agreement. */
export async function missionContext(tx: Tx, deps: BackgroundDeps, target: Target, lock = false) {
  const viewer = await missionAgent(tx, deps, target.agentId);
  if (!viewer || viewer.organizationId !== target.organizationId || viewer.userId !== target.userId)
    return null;
  const { agent, userId } = viewer;
  const { conversationId, rootMessageId } = target;
  const query = tx
    .select()
    .from(conversations)
    .where(and(eq(conversations.id, conversationId), isNull(conversations.archivedAt)));
  const [conv] = lock ? await query.for("update") : await query;
  if (
    !conv ||
    (!isDirectKind(conv.kind) && conv.kind !== "channel") ||
    !(await createConversationAccess(deps.core).isReadable(tx, userId, conversationId, {
      kinds: BOT_TURN_KINDS,
    }))
  )
    return null;
  if (lock)
    await tx
      .select({ id: conversationMembers.memberId })
      .from(conversationMembers)
      .where(eq(conversationMembers.conversationId, conversationId))
      .for("share");
  if (isDirectKind(conv.kind)) {
    if (rootMessageId) return null;
  } else {
    if (!rootMessageId) return null;
    const root = tx
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.id, rootMessageId),
          eq(messages.conversationId, conversationId),
          isNull(messages.threadId),
          isNull(messages.deletedAt),
        ),
      );
    if (!(lock ? await root.for("share") : await root).length) return null;
  }
  const human = await channelFacts(tx, conv, { kind: "user", id: userId });
  const bot = await channelFacts(tx, conv, { kind: "agent", id: agent.id });
  if (
    !bot.viewerRole ||
    !(await deps.perms.decide(tx, viewer.viewer, "channel.post", channelResource(human))).allowed ||
    !(await deps.perms.decide(tx, { kind: "agent", agentId: agent.id }, "channel.post", channelResource(bot)))
      .allowed
  )
    return null;
  const audience = await conversationAudience(tx, target);
  if (!audience.unbounded && !audience.userIds.includes(userId)) return null;
  const policy = await loadTaskPolicy(tx, agent);
  const name = backgroundText(200).safeParse(agent.name);
  return { audience, policy, conversationKind: conv.kind, agentName: name.success ? name.data : "Agent" };
}
type Context = NonNullable<Awaited<ReturnType<typeof missionContext>>>;
export type ReviewedMission = {
  row: MissionRow;
  revision: typeof missionRevisions.$inferSelect;
  context: Context;
  current: boolean;
};

export async function readMission(
  tx: Tx,
  deps: BackgroundDeps,
  id: string,
  lock = false,
): Promise<ReviewedMission | null> {
  const select = tx.select().from(missions).where(eq(missions.id, id));
  const [row] = lock ? await select.for("update") : await select;
  if (!row) return null;
  const context = await missionContext(tx, deps, row, lock);
  if (!context) return null;
  const [revision] = await tx
    .select()
    .from(missionRevisions)
    .where(and(eq(missionRevisions.missionId, id), eq(missionRevisions.revision, row.revision)));
  if (!revision) return null;
  const { maxTurns, maxHours, enabled } = context.policy;
  const current =
    enabled &&
    revision.actionHash ===
      missionHash({ ...row, plan: revision.plan, audience: context.audience, maxTurns, maxHours });
  return { row, revision, context, current };
}

export async function auditMission(
  tx: Tx,
  deps: BackgroundDeps,
  row: MissionRow,
  action: "proposed" | "edited" | "accepted" | "declined",
) {
  const byBot = action === "proposed" && row.proposedByEventId;
  await deps.core.audit.record(tx, {
    action: `background.mission_${action}`,
    resourceType: "mission",
    resourceId: row.id,
    actorKind: byBot ? "agent" : "user",
    actorId: byBot ? row.agentId : row.userId,
    userId: row.userId,
    agentId: row.agentId,
    metadata: {
      conversationId: row.conversationId,
      revision: row.revision,
      ...(row.taskId ? { taskId: row.taskId } : {}),
    },
  });
}
export async function saveMissionTerms(
  tx: Tx,
  deps: BackgroundDeps,
  row: MissionRow,
  ctx: Context,
  plan: MissionPlan,
) {
  if (!ctx.policy.enabled) throw conflict("Long tasks are unavailable for this agent.", "policy_off");
  const { maxTurns, maxHours } = ctx.policy;
  const { organizationId, userId, agentId, id: missionId, revision } = row;
  const actionHash = missionHash({ ...row, plan, audience: ctx.audience, maxTurns, maxHours });
  await tx
    .insert(missionRevisions)
    .values({ organizationId, userId, agentId, missionId, revision, actionHash, plan, maxTurns, maxHours });
  await auditMission(tx, deps, row, revision === 1 ? "proposed" : "edited");
}
export async function proposeMission(
  tx: Tx,
  deps: BackgroundDeps,
  agentId: string,
  input: MissionCreate,
  eventId?: string,
) {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) throw notFound();
  const { conversationId, rootMessageId, requestId } = input;
  const target = { organizationId, userId, agentId, conversationId, rootMessageId };
  const previous = await backgroundRequest(tx, requestId, "mission.propose", {
    ...target,
    plan: input.plan,
    eventId: eventId ?? null,
  });
  if (previous.previous) {
    const saved = await readMission(tx, deps, previous.previous);
    if (!saved) throw notFound();
    return saved.row;
  }
  const current = await missionContext(tx, deps, target, true);
  if (!current) throw notFound();
  const [row] = await tx
    .insert(missions)
    .values({ ...target, proposedByEventId: eventId ?? null })
    .returning();
  if (!row) throw new Error("No mission after insert");
  await saveMissionTerms(tx, deps, row, current, MissionPlan.parse(input.plan));
  await previous.save(row.id);
  return row;
}
