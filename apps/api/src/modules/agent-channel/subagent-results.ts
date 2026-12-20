import {
  AgentChannelSubagentResult,
  AgentChannelSubagentResultResponse,
  BUILTIN_TOOLS,
} from "@ocw/contracts";
import {
  agentToolCalls as C,
  taskHelpers as H,
  agentTurns as T,
  type Tx,
  backgroundExecutions as X,
} from "@ocw/db";
import { and, eq } from "drizzle-orm";
import type { App } from "../../core";
import { notFound } from "../../lib/errors";
import { type CellPrincipal, cellOf } from "./auth";
import { claimToolCall, finishToolCall } from "./claim";
import { interruptHelper } from "./private-admission";
import { authorizedHelper, lockHelperExecution } from "./private-guard";
import { MAX_HELPER_TURNS, queueHelper } from "./subagent-queue";
import { settleBatch } from "./subagent-wakes";
import type { HelperDeps } from "./subagents";
import { refreshTaskCard } from "./task-card";
import { lockOrganizationTasks, lockTask } from "./tasks";

/** A private result cannot name a sibling. Its references are re-read by
 * the owning modules for the original audience before any claim is saved. */
export async function completeHelper(
  tx: Tx,
  deps: HelperDeps,
  cell: CellPrincipal,
  input: AgentChannelSubagentResult,
) {
  const { core } = deps;
  await lockOrganizationTasks(tx);
  if (!cell.privateTurn || cell.privateTurn.eventId !== input.eventId) return null;
  const locked = await lockHelperExecution(tx, input, "admitted", cell.privateTurn);
  if (!locked) return null;
  const { task, helper: h, execution: x } = locked;
  const current = await authorizedHelper(tx, deps, locked, cell.credentialId);
  const refused = () => interruptHelper(tx, core, task, h, x.eventId);
  if (!current) return refused();
  const { turn } = current;
  if (x.approvalId) {
    const [used] = await tx
      .select({ id: C.id })
      .from(C)
      .where(
        and(
          eq(C.eventId, x.eventId),
          eq(C.approvalId, x.approvalId),
          eq(C.decision, "allowed"),
          eq(C.status, "ok"),
        ),
      );
    if (!used) return refused();
  }
  const scope = {
    agentId: h.agentId,
    conversationId: h.conversationId,
    taskId: task.id,
    ...(h.references.length ? { eventId: h.parentEventId, allowed: h.references } : { eventId: x.eventId }),
  };
  const checked = await core.projectHelperClaims?.(tx, scope, input.claims);
  const claims = input.claims.filter((_, i) => !!checked?.[i]?.text);
  const tool = BUILTIN_TOOLS.subagentResult;
  // Like task_finish this closes an already admitted execution. It gives
  // the bot no new tool authority and cannot be repeated.
  const call = await claimToolCall(tx, core, {
    cell,
    turn,
    tool,
    flags: { sideEffecting: false, untrustedOutput: true },
    web: false,
    uncapped: true,
    sourceKind: "builtin",
    sourceId: null,
    target: h.id,
    reason: null,
    metadata: { eventId: x.eventId, taskId: task.id, claims: claims.length },
  });
  if (!call.allowed) return refused();
  const more = h.mailbox.length > 0 && h.sequence < MAX_HELPER_TURNS;
  const status = more
    ? "queued"
    : input.status === "complete" && input.claims.length === claims.length
      ? "complete"
      : "unresolved";
  const finishedAt = new Date().toISOString();
  await tx.update(T).set({ doneAt: finishedAt }).where(eq(T.eventId, x.eventId));
  await tx.update(X).set({ state: "completed", finishedAt }).where(eq(X.id, x.id));
  const [saved] = await tx
    .update(H)
    .set({
      status,
      claims,
      approvalId: null,
      updatedAt: finishedAt,
      ...(more ? { sequence: h.sequence + 1 } : { mailbox: [] }),
    })
    .where(eq(H.id, h.id))
    .returning();
  if (!saved) throw new Error("Missing helper result");
  await finishToolCall(tx, core, {
    cell,
    callId: call.callId,
    status: "ok",
    durationMs: 0,
    metadata: { claims: claims.length },
  });
  await core.audit.record(tx, {
    action: "background.helper_result",
    actorKind: "agent",
    actorId: h.agentId,
    userId: h.userId,
    agentId: h.agentId,
    resourceType: "task_helper",
    resourceId: h.id,
    metadata: { taskId: h.taskId, eventId: x.eventId, ordinal: x.ordinal, claims: claims.length },
  });
  if (more) await queueHelper(tx, core, saved);
  else await settleBatch(tx, core, task, h.batchId);
  await refreshTaskCard(tx, core, (await lockTask(tx, task.id)) ?? task);
  return { ok: true as const, status: saved.status };
}
export function registerHelperResult(app: App, deps: HelperDeps) {
  app.post(
    "/subagents/result",
    {
      config: { authz: "cell" },
      schema: {
        tags: ["agent-channel"],
        security: [{ cellToken: [] }],
        body: AgentChannelSubagentResult,
        response: { 200: AgentChannelSubagentResultResponse },
      },
    },
    async (req) => {
      const cell = cellOf(req);
      if (!cell.privateTurn) throw notFound();
      const response = await deps.core.db.withTenant(
        { organizationId: cell.organizationId, userId: cell.privateTurn.userId },
        (tx) => completeHelper(tx, deps, cell, req.body),
      );
      if (!response) throw notFound();
      return response;
    },
  );
}
