import { AgentChannelPrivateAdmission, type AgentChannelPrivateAdmit } from "@ocw/contracts";
import {
  taskHelpers as H,
  botTasks as K,
  agentTurns as T,
  type Tx,
  backgroundExecutions as X,
} from "@ocw/db";
import { eq } from "drizzle-orm";
import type { Core } from "../../core";
import { consumeTurn } from "../bot-capabilities";
import type { CellPrincipal } from "./auth";
import { cancelPrivateEvents } from "./background-turn";
import { authorizedHelper, lockHelperExecution } from "./private-guard";
import { type HelperRow, roomForHelper } from "./subagent-queue";
import { settleBatch } from "./subagent-wakes";
import type { HelperDeps } from "./subagents";
import { refreshTaskCard } from "./task-card";
import { type BotTaskRow, lockOrganizationTasks } from "./tasks";

export async function interruptHelper(tx: Tx, core: Core, task: BotTaskRow, h: HelperRow, eventId?: string) {
  const now = new Date();
  if (eventId) await cancelPrivateEvents(tx, core, [eventId], now);
  await tx
    .update(H)
    .set({ status: "interrupted", approvalId: null, mailbox: [], updatedAt: now.toISOString() })
    .where(eq(H.id, h.id));
  await core.audit.record(tx, {
    action: "background.helper_interrupted",
    actorKind: "system",
    userId: h.userId,
    agentId: h.agentId,
    resourceType: "task_helper",
    resourceId: h.id,
    metadata: { taskId: task.id, ordinal: h.sequence },
  });
  await settleBatch(tx, core, task, h.batchId);
  await refreshTaskCard(tx, core, task);
  return null;
}
/** The queue is not a model debit. Only a lane that made it to the front
 * and still has the same lease may collect its inputs and use one turn. */
export async function admitHelper(
  tx: Tx,
  deps: HelperDeps,
  cell: CellPrincipal,
  input: AgentChannelPrivateAdmit,
) {
  const { core } = deps;
  await lockOrganizationTasks(tx);
  const locked = await lockHelperExecution(tx, input, "queued", input);
  if (!locked) return null;
  const { task, helper: h, execution: x } = locked;
  const authority = await authorizedHelper(tx, deps, locked, cell.credentialId);
  const abort = () => interruptHelper(tx, core, task, h, x.eventId);
  if (!authority) return abort();
  const { policy, turn, parent } = authority;
  if (!(await roomForHelper(tx, task, policy.dailyLimit, 0))) return abort();
  const now = new Date();
  const deadline = new Date(
    Math.min(
      Date.parse(task.deadlineAt),
      authority.grant ? Date.parse(authority.grant.pin.useBy) : Infinity,
      now.getTime() + 15 * 60000,
    ),
  ).toISOString();
  if (!x.leaseUntil || Date.parse(x.leaseUntil) <= now.getTime() || Date.parse(deadline) <= now.getTime())
    return abort();
  if (!(await consumeTurn(tx, h.agentId, policy.dailyLimit, now)).ok) return abort();
  const admittedAt = now.toISOString();
  const offer = { ...policy.turn, tainted: policy.turn.tainted || turn.tainted || parent.tainted };
  await tx
    .update(T)
    .set({
      tools: offer.tools,
      toolFlags: offer.toolFlags,
      tainted: offer.tainted,
      memberData: turn.memberData || parent.memberData,
      sessionOutputRead: turn.sessionOutputRead || parent.sessionOutputRead,
    })
    .where(eq(T.eventId, x.eventId));
  await tx
    .update(K)
    .set({ turnsUsed: task.turnsUsed + 1 })
    .where(eq(K.id, task.id));
  await tx.update(X).set({ state: "admitted", admittedAt, leaseUntil: deadline }).where(eq(X.id, x.id));
  await tx.update(H).set({ status: "running", updatedAt: admittedAt, mailbox: [] }).where(eq(H.id, h.id));
  await core.audit.record(tx, {
    action: "background.helper_admitted",
    actorKind: "agent",
    actorId: h.agentId,
    userId: h.userId,
    agentId: h.agentId,
    resourceType: "task_helper",
    resourceId: h.id,
    metadata: { taskId: task.id, eventId: x.eventId, ordinal: x.ordinal },
  });
  await refreshTaskCard(tx, core, task);
  return AgentChannelPrivateAdmission.parse({
    eventId: x.eventId,
    agentId: h.agentId,
    laneId: h.id,
    model: policy.model,
    deadline,
    assignment: h.assignment,
    mailbox: h.mailbox,
    references: h.references,
    turn: offer,
    ...(authority.grant ? { pin: authority.grant.pin } : {}),
  });
}
