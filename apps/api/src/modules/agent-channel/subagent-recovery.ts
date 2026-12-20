import { taskHelpers as H, backgroundExecutions as X } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import { pendingHelperTool } from "../tool-approval";
import { interruptHelper } from "./private-admission";
import { authorizedHelper, helperAuthority } from "./private-guard";
import { activeHelper, helperEventId, queueHelper, taskHelpers } from "./subagent-queue";
import { closeHelperRequests, resumeHelper } from "./subagent-return";
import { type HelperDeps, helperPolicy } from "./subagents";
import { isActiveTask, lockOrganizationTasks, lockTask, stopTask } from "./tasks";

type Actor = { organizationId: string; userId: string; agentId: string };
/** Only a never-published queue item can be redelivered. A private event
 * has one ordinal and one connection. Once the worker loses that event, it
 * must not infer that a model or an external action never ran. */
export async function recoverHelper(
  deps: HelperDeps,
  actor: Actor,
  lookup: { executionId: string } | { helperId: string },
  now: Date,
) {
  const { core } = deps;
  await core.db.withTenant(actor, async (tx) => {
    const [prior] =
      "executionId" in lookup
        ? await tx.select({ helperId: X.helperId }).from(X).where(eq(X.id, lookup.executionId))
        : [lookup];
    if (!prior?.helperId) return;
    const [head] = await tx
      .select({ taskId: H.taskId })
      .from(H)
      .where(and(eq(H.id, prior.helperId), eq(H.userId, actor.userId), eq(H.agentId, actor.agentId)));
    if (!head) return;
    await lockOrganizationTasks(tx);
    const k = await lockTask(tx, head.taskId);
    if (!k || !isActiveTask(k) || k.requesterUserId !== actor.userId || k.agentId !== actor.agentId) return;
    const h = (await taskHelpers(tx, k.id, true)).find((row) => row.id === prior.helperId);
    if (!h || !activeHelper(h.status)) return;
    const eventId = helperEventId(h.id, h.sequence);
    const [x] = await tx
      .select()
      .from(X)
      .where(and(eq(X.eventId, eventId), eq(X.helperId, h.id)))
      .for("update");
    if ("executionId" in lookup) {
      if (x?.id !== lookup.executionId || !x.leaseUntil || Date.parse(x.leaseUntil) > now.getTime()) return;
    } else if (Date.parse(h.recheckAt) > now.getTime()) return;
    if (Date.parse(k.deadlineAt) <= now.getTime()) {
      await stopTask(tx, core, k, "budget_time");
      return;
    }
    if (!(await helperPolicy(tx, deps, k, h.parentEventId))) {
      await stopTask(tx, core, k, "access_lost", { notify: false });
      return;
    }
    await tx
      .update(H)
      .set({ recheckAt: new Date(now.getTime() + 60_000).toISOString() })
      .where(eq(H.id, h.id));
    if (!x && h.status === "queued") {
      await queueHelper(tx, core, h);
      return;
    }
    if (h.status === "approval") {
      const next = await resumeHelper(tx, core, k, h, now);
      if (next) {
        await queueHelper(tx, core, next);
        return;
      }
      // A final refusal may already have settled the slot.
      const [current] = await tx.select({ status: H.status }).from(H).where(eq(H.id, h.id));
      if (current?.status !== "approval") return;
      const tool = await pendingHelperTool(tx, h);
      if (
        x?.leaseUntil &&
        Date.parse(x.leaseUntil) > now.getTime() &&
        tool &&
        (await helperAuthority(tx, deps, k, h, tool))
      )
        return;
      await closeHelperRequests(tx, core, [h]);
    } else if (
      x?.leaseUntil &&
      Date.parse(x.leaseUntil) > now.getTime() &&
      ((x.state === "admitted" && h.status === "running") ||
        (x.state === "queued" && h.status === "queued")) &&
      (await authorizedHelper(tx, deps, { task: k, helper: h, execution: x }))
    )
      return;
    await interruptHelper(tx, core, k, h, x?.eventId);
  });
}
