import { type BackgroundListQuery, type MissionList, MissionView } from "@ocw/contracts";
import { backgroundEvidence, botTasks, missions, type Tx } from "@ocw/db";
import { and, desc, eq, lt } from "drizzle-orm";
import { notFound } from "../../lib/errors";
import { activeTaskIn } from "../agent-channel";
import type { BackgroundDeps } from "./access";
import { projectCriteria } from "./evidence-view";
import { missionAgent, type ReviewedMission, readMission } from "./mission-plan";

export async function projectMission(
  tx: Tx,
  deps: BackgroundDeps,
  review: ReviewedMission,
): Promise<MissionView> {
  const { row, context, revision, current } = review;
  const { id, agentId, conversationId, rootMessageId, step, status, taskId, version } = row;
  const { plan, actionHash, maxTurns, maxHours } = revision;
  const [task] = taskId
    ? await tx
        .select()
        .from(botTasks)
        .where(
          and(
            eq(botTasks.id, taskId),
            eq(botTasks.agentId, agentId),
            eq(botTasks.requesterUserId, row.userId),
            eq(botTasks.conversationId, conversationId),
            eq(botTasks.kind, "task"),
          ),
        )
    : [];
  if (taskId && !task) throw notFound();
  const records = task
    ? await tx
        .select()
        .from(backgroundEvidence)
        .where(and(eq(backgroundEvidence.missionId, id), eq(backgroundEvidence.revision, row.revision)))
    : [];
  const criteria = records.length
    ? await projectCriteria(tx, deps, { agentId, conversationId, taskId: task?.id }, plan.criteria, records)
    : plan.criteria.map((c) => ({ ...c, outcome: "pending" as const, checkedAt: null, evidence: [] }));
  const count = context.audience.userIds.length;
  const audience = context.audience.unbounded
    ? "Everyone who can read this channel"
    : count === 1
      ? "Only you and this agent"
      : `${count} people in this conversation`;
  const occupied =
    status === "draft" &&
    !!(await activeTaskIn(tx, { agentId, conversationId, threadRootId: rootMessageId }));
  return MissionView.parse({
    requester: true,
    agentName: context.agentName,
    conversationKind: context.conversationKind,
    taskMessageId: task?.cardMessageId ?? null,
    finishedAt: task?.finishedAt ? new Date(task.finishedAt).toISOString() : null,
    occupied,
    id,
    agentId,
    conversationId,
    rootMessageId,
    step,
    status,
    taskId,
    version,
    audience,
    plan,
    actionHash,
    maxTurns,
    maxHours,
    revision: row.revision,
    canDecide: current && status === "draft",
    criteria,
    taskStatus: task?.status ?? null,
    outcome: task?.outcome ?? null,
    startedAt: task ? new Date(task.startedAt).toISOString() : null,
    deadline: task ? new Date(task.deadlineAt).toISOString() : null,
    remainingTurns: task ? Math.max(0, task.maxTurns - task.turnsUsed) : maxTurns,
  });
}
/** A confirmed mission is visible as a plan only to a controlling turn
 * whose current conversation still matches the reviewed audience. */
export async function missionForTurn(tx: Tx, deps: BackgroundDeps, taskId: string) {
  const [item] = await tx
    .select({ id: missions.id })
    .from(missions)
    .where(and(eq(missions.taskId, taskId), eq(missions.status, "accepted")));
  if (!item) return null;
  const review = await readMission(tx, deps, item.id);
  if (!review?.current) return null;
  const { plan, step, version, criteria } = await projectMission(tx, deps, review);
  return { plan, step, version, met: criteria.filter((c) => c.outcome === "met").map((c) => c.id) };
}

export async function missionDetail(tx: Tx, deps: BackgroundDeps, id: string) {
  const review = await readMission(tx, deps, id);
  if (!review) throw notFound();
  return projectMission(tx, deps, review);
}

/** This projection is callable only after the task route establishes the current
 * viewer. It cannot grant decisions or return drafts. The owner's evidence must
 * already have passed the complete audience check. */
export function sharedMission(view: MissionView, taskId: string, requester: boolean): MissionView | null {
  return view.status === "accepted" && view.taskId === taskId
    ? { ...view, requester, agentName: requester ? view.agentName : "Agent", canDecide: false }
    : null;
}

export async function listMissions(
  tx: Tx,
  deps: BackgroundDeps,
  agentId: string,
  { cursor, limit }: BackgroundListQuery,
): Promise<MissionList> {
  if (!(await missionAgent(tx, deps, agentId))) throw notFound();
  const items: MissionView[] = [];
  // Only return a cursor for an authorized item. Skip revoked roots without
  // exposing their IDs, counts or original positions.
  while (items.length <= limit) {
    const rows = await tx
      .select({ id: missions.id })
      .from(missions)
      .where(and(eq(missions.agentId, agentId), cursor ? lt(missions.id, cursor) : undefined))
      .orderBy(desc(missions.id))
      .limit(limit + 1);
    for (const row of rows) {
      cursor = row.id;
      const current = await readMission(tx, deps, row.id);
      if (!current) continue;
      if (items.length === limit) return { items, nextCursor: items.at(-1)?.id ?? null };
      items.push(await projectMission(tx, deps, current));
    }
    if (rows.length < limit + 1) break;
  }
  return { items, nextCursor: null };
}
