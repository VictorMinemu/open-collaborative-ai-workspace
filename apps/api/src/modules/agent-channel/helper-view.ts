import { type BackgroundDenial, BUILTIN_TOOLS, type HelperClaim, type HelperView } from "@ocw/contracts";
import { agents as A, agentToolCalls as C, agentTurns as T, type Tx } from "@ocw/db";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import type { Core } from "../../core";
import { backgroundScope } from "../bot-capabilities";
import { conversationAudience } from "./memory-files";
import { selectPrivateConnection } from "./private-capabilities";
import { activeHelper, type HelperRow, MAX_HELPERS, taskHelpers } from "./subagent-queue";
import type { HelperDeps } from "./subagents";
import { type BotTaskRow, isActiveTask, mayStopTask } from "./tasks";

async function visibleHelperRows(tx: Tx, task: BotTaskRow, viewerId: string) {
  const audience = await conversationAudience(tx, task);
  if (!audience.unbounded && !audience.userIds.includes(viewerId)) return [];
  const [agent] = await tx
    .select()
    .from(A)
    .where(and(eq(A.id, task.agentId), isNull(A.deletedAt)));
  if (!agent || agent.status === "disabled") return [];
  const rows = await taskHelpers(tx, task.id);
  if (!rows.length) return [];
  const scope = backgroundScope(agent, audience);
  const parents = await tx
    .select({ id: T.eventId })
    .from(T)
    .where(
      and(
        eq(T.agentId, task.agentId),
        eq(T.userId, task.requesterUserId),
        eq(T.conversationId, task.conversationId),
        eq(T.taskId, task.id),
        eq(T.backgroundScopeHash, scope),
        isNull(T.privateKind),
        inArray(
          T.eventId,
          rows.map((r) => r.parentEventId),
        ),
      ),
    );
  return rows.filter((h) => parents.some((p) => p.id === h.parentEventId));
}
async function claims(tx: Tx, core: Core, h: HelperRow) {
  const { agentId, conversationId, taskId } = h;
  return (await core.projectHelperClaims?.(tx, { agentId, conversationId, taskId }, h.claims)) ?? [];
}
export async function listHelpers(tx: Tx, core: Core, task: BotTaskRow) {
  const rows = await visibleHelperRows(tx, task, task.requesterUserId);
  const items = [];
  for (const h of rows) {
    const visible = await claims(tx, core, h);
    const checked: HelperClaim[] = h.claims.filter((_, i) => !!visible[i]?.text);
    items.push({ helperId: h.id, name: h.name, status: h.status, claims: checked });
  }
  return { ok: true as const, items };
}
export async function helperViews(tx: Tx, { core, perms }: HelperDeps, task: BotTaskRow, viewerId: string) {
  const rows = await visibleHelperRows(tx, task, viewerId);
  const views: HelperView[] = [];
  const owner = viewerId === task.requesterUserId;
  const canStop = owner && isActiveTask(task) && (await mayStopTask(tx, core, perms, task, viewerId));
  for (const h of rows) {
    const { id, name, slot, status } = h;
    const evidence =
      !h.references.length ||
      (await core.checkBackgroundEvidence?.(
        tx,
        { agentId: h.agentId, conversationId: h.conversationId, taskId: h.taskId },
        h.references,
      ));
    views.push({
      id,
      name,
      slot,
      status,
      assignment: owner && evidence ? h.assignment : null,
      claims: await claims(tx, core, h),
      // Only the approval service can authorize this link, in the viewer transaction.
      approvalId: status === "approval" && isActiveTask(task) ? h.approvalId : null,
      updatedAt: new Date(h.updatedAt).toISOString(),
      canStop: canStop && activeHelper(status),
    });
  }
  return views;
}

// Decisions are hints only. Do not reveal private capacity or tool call history
// to a different audience, even to a moderator with authority over the root.
export async function helperAvailability(
  tx: Tx,
  deps: HelperDeps,
  task: BotTaskRow,
  viewerId: string,
  views: HelperView[],
): Promise<BackgroundDenial | null> {
  if (task.requesterUserId !== viewerId || (task.helpersAttached && !views.length)) return null;
  if (!isActiveTask(task)) return task.status === "done" ? null : "stopped";
  const last = task.currentEventId
    ? (
        await tx
          .select({ reason: C.reason })
          .from(C)
          .where(
            and(
              eq(C.eventId, task.currentEventId),
              eq(C.agentId, task.agentId),
              eq(C.userId, viewerId),
              eq(C.tool, BUILTIN_TOOLS.subagentLaunch),
            ),
          )
          .orderBy(desc(C.createdAt), desc(C.id))
          .limit(1)
      )[0]
    : undefined;
  if (!views.length && !last) return null;
  if (views.length >= MAX_HELPERS || task.turnsUsed + 2 > task.maxTurns || last?.reason === "limit")
    return "limit";
  if (!(await selectPrivateConnection(tx, deps, "helper"))) return "unsupported";
  return last?.reason === "name_conflict" ? "name_conflict" : null;
}
