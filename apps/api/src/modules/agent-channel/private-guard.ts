import { type AgentChannelPrivateAdmit, BUILTIN_TOOLS } from "@ocw/contracts";
import { agentTurns as T, type Tx, tenantOf, backgroundExecutions as X } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import { approvalParent } from "../approval";
import { helperGrant } from "../tool-approval";
import type { AgentTurnRow } from "./claim";
import { selectPrivateConnection } from "./private-capabilities";
import { type HelperRow, helperEventId, taskHelpers } from "./subagent-queue";
import { type HelperDeps, helperPolicy } from "./subagents";
import { type BotTaskRow, isActiveTask, lockTask } from "./tasks";

type Execution = typeof X.$inferSelect;
type Stage = "queued" | "admitted";
export type LockedHelper = { task: BotTaskRow; helper: HelperRow; execution: Execution };
export type PrivateTurnGuard = (tx: Tx, turn: AgentTurnRow, tool?: string) => Promise<AgentTurnRow | null>;

/** A lookup never grants authority. Lock the task before any helper, attempt
 * or turn so that Stop, approval, a new message and admission have one order. */
export async function lockHelperExecution(
  tx: Tx,
  input: Pick<AgentChannelPrivateAdmit, "agentId" | "eventId">,
  stage: Stage,
  binding?: Pick<AgentChannelPrivateAdmit, "laneId" | "connectionId">,
): Promise<LockedHelper | null> {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) return null;
  const [ref] = await tx
    .select({ taskId: X.taskId })
    .from(X)
    .where(and(eq(X.eventId, input.eventId), eq(X.agentId, input.agentId), eq(X.userId, userId)));
  if (!ref?.taskId) return null;
  const task = await lockTask(tx, ref.taskId);
  if (
    !task ||
    task.requesterUserId !== userId ||
    task.agentId !== input.agentId ||
    task.organizationId !== organizationId
  )
    return null;
  const siblings = await taskHelpers(tx, task.id, true);
  const [execution] = await tx
    .select()
    .from(X)
    .where(and(eq(X.eventId, input.eventId), eq(X.taskId, task.id), eq(X.state, stage)))
    .for("update");
  if (
    !execution ||
    (binding && (binding.laneId !== execution.laneId || binding.connectionId !== execution.connectionId))
  )
    return null;
  const helper = siblings.find((h) => h.id === execution.helperId);
  if (
    !helper ||
    helper.status !== (stage === "queued" ? "queued" : "running") ||
    helper.id !== execution.laneId ||
    helper.parentEventId !== execution.parentEventId ||
    helper.sequence !== execution.ordinal ||
    helperEventId(helper.id, helper.sequence) !== execution.eventId ||
    helper.userId !== userId ||
    helper.conversationId !== task.conversationId ||
    helper.agentId !== task.agentId ||
    helper.approvalId !== execution.approvalId
  )
    return null;
  return { task, helper, execution };
}
export async function helperAuthority(
  tx: Tx,
  deps: HelperDeps,
  task: BotTaskRow,
  h: HelperRow,
  pin?: string,
) {
  if (
    task.kind !== "task" ||
    !isActiveTask(task) ||
    task.finishedAt ||
    Date.parse(task.deadlineAt) <= Date.now()
  )
    return null;
  const policy = await helperPolicy(tx, deps, task, h.parentEventId, pin);
  if (!policy) return null;
  const { agentId, conversationId, taskId, parentEventId: eventId } = h;
  if (
    h.references.length &&
    !(await deps.core.checkBackgroundEvidence?.(
      tx,
      { agentId, conversationId, taskId, eventId },
      h.references,
    ))
  )
    return null;
  return policy;
}
/** Re-decide for every use, including after returning from an external
 * read. The parent may have reported done while its task is waiting. */
export async function authorizedHelper(
  tx: Tx,
  deps: HelperDeps,
  locked: LockedHelper,
  credentialId?: string,
) {
  const { task, helper: h, execution: x } = locked;
  if (!x.leaseId || !x.leaseUntil || Date.parse(x.leaseUntil) <= Date.now()) return null;
  const grant = x.approvalId && x.state === "queued" ? await helperGrant(tx, h) : null;
  if (x.approvalId && x.state === "queued" && !grant) return null;
  const policy = await helperAuthority(tx, deps, task, h, grant?.pin.tool);
  if (!policy || policy.modelRevision !== x.modelRevision) return null;
  const parent = await approvalParent(tx, x.eventId);
  if (
    !parent ||
    parent.turn.eventId !== h.parentEventId ||
    parent.id !== h.id ||
    parent.name !== h.name ||
    parent.turn.stoppedAt
  )
    return null;
  const [turn] = await tx.select().from(T).where(eq(T.eventId, x.eventId)).for("update");
  if (
    !turn ||
    turn.doneAt ||
    turn.stoppedAt ||
    turn.privateKind !== "helper" ||
    turn.taskId !== task.id ||
    turn.originKind !== "task" ||
    turn.originRef !== task.id ||
    turn.userId !== h.userId ||
    turn.agentId !== h.agentId ||
    turn.conversationId !== h.conversationId ||
    turn.backgroundScopeHash !== policy.modelRevision
  )
    return null;
  if (
    !(await selectPrivateConnection(tx, deps, "helper", {
      connectionId: x.connectionId,
      ...(credentialId ? { credentialId } : {}),
    }))
  )
    return null;
  if (Date.parse(x.leaseUntil) <= Date.now() || Date.parse(task.deadlineAt) <= Date.now()) return null;
  if (grant && turn.messageId !== grant.messageId) return null;
  return { policy, turn, parent: parent.turn, grant };
}
export function guardPrivateTurn(deps: HelperDeps): PrivateTurnGuard {
  return async (tx, turn, tool) => {
    if (turn.privateKind !== "helper") return null;
    const locked = await lockHelperExecution(tx, turn, "admitted");
    if (!locked) return null;
    const authority = await authorizedHelper(tx, deps, locked);
    if (!authority) return null;
    const offered = authority.policy.turn.tools;
    if (tool && (!authority.turn.tools.includes(tool) || !offered.includes(tool))) return null;
    if (!offered.includes(BUILTIN_TOOLS.subagentResult)) return null;
    return authority.parent;
  };
}
