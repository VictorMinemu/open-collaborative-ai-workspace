import type {
  AgentChannelMissionProgress,
  AgentChannelMissionPropose,
  BackgroundDenial,
} from "@ocw/contracts";
import { backgroundEvidence as E, missions as M, type Tx, tenantOf } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import { backgroundRequest } from "../../lib/background-request";
import type { BackgroundDeps } from "./access";
import { verifyEvidence } from "./evidence";
import { proposeMission, readMission } from "./mission-plan";
import { projectMission, sharedMission } from "./mission-view";

type Thread = { conversationId: string; rootMessageId: string | null };
const deny = (code: BackgroundDenial) => ({ ok: false as const, code });
async function taskReview(tx: Tx, deps: BackgroundDeps, taskId: string, lock: boolean) {
  const [mission] = await tx
    .select({ id: M.id })
    .from(M)
    .where(and(eq(M.taskId, taskId), eq(M.status, "accepted")));
  if (!mission) return null;
  const review = await readMission(tx, deps, mission.id, lock);
  return review?.row.taskId === taskId ? review : null;
}

/** The task has already been locked by Agent Channel. A request ID can
 * repeat only for the same controller, question and evidence. */
export async function missionProgress(
  tx: Tx,
  deps: BackgroundDeps,
  taskId: string,
  input: AgentChannelMissionProgress,
) {
  const review = await taskReview(tx, deps, taskId, true);
  if (!review?.current || review.row.agentId !== input.agentId) return deny("not_in_turn");
  const {
    row,
    revision: { plan },
  } = review;
  const request = await backgroundRequest(tx, input.requestId, "mission.progress", { taskId, ...input });
  const { id, agentId, userId, organizationId, conversationId, revision } = row;
  if (!request.previous) {
    const { criterionId, references, step, expectedVersion, eventId } = input;
    if (
      row.version !== expectedVersion ||
      step < row.step ||
      step > row.step + 1 ||
      step > plan.steps.length ||
      !plan.criteria.some((c) => c.id === criterionId)
    )
      return deny("conflict");
    if (!(await verifyEvidence(tx, deps, { agentId, conversationId, taskId, eventId }, references)))
      return deny("invalid_evidence");
    const fact = { outcome: "met" as const, references, checkedAt: new Date().toISOString() };
    await tx
      .insert(E)
      .values({ organizationId, userId, agentId, missionId: id, revision, criterionId, ...fact })
      .onConflictDoUpdate({
        target: [E.organizationId, E.missionId, E.revision, E.criterionId],
        set: { ...fact, version: sql`${E.version}+1` },
      });
    const [saved] = await tx
      .update(M)
      .set({ step, version: row.version + 1 })
      .where(and(eq(M.id, id), eq(M.version, row.version)))
      .returning();
    if (!saved) throw new Error("Mission changed under lock");
    review.row = saved;
    await request.save(id);
    await deps.core.audit.record(tx, {
      action: "background.mission_progress",
      actorKind: "agent",
      actorId: agentId,
      userId,
      agentId,
      resourceType: "mission",
      resourceId: id,
      metadata: { taskId, eventId, criterionId, version: saved.version, revision, step },
    });
  }
  const live = await projectMission(tx, deps, review);
  return {
    ok: true as const,
    version: live.version,
    met: live.criteria.filter((c) => c.outcome === "met").length,
  };
}

export function missionCommands(deps: BackgroundDeps) {
  return {
    async propose(tx: Tx, thread: Thread, input: AgentChannelMissionPropose) {
      const { agentId, plan, eventId, requestId } = input;
      const row = await proposeMission(tx, deps, agentId, { ...thread, plan, requestId }, eventId);
      return { ok: true as const, missionId: row.id, version: row.version };
    },
    progress: (tx: Tx, taskId: string, input: AgentChannelMissionProgress) =>
      missionProgress(tx, deps, taskId, input),
    async complete(tx: Tx, taskId: string) {
      const review = await taskReview(tx, deps, taskId, true);
      if (!review?.current || review.row.userId !== tenantOf(tx).userId) return false;
      const view = await projectMission(tx, deps, review);
      return view.criteria.every((c) => c.outcome === "met");
    },
    async view(tx: Tx, taskId: string, viewerId: string) {
      const review = await taskReview(tx, deps, taskId, true);
      if (!review) return null;
      if (
        review.row.userId !== viewerId &&
        (!review.current ||
          (!review.context.audience.unbounded && !review.context.audience.userIds.includes(viewerId)))
      )
        return null;
      return sharedMission(await projectMission(tx, deps, review), taskId, review.row.userId === viewerId);
    },
  };
}
export type MissionCommands = ReturnType<typeof missionCommands>;
