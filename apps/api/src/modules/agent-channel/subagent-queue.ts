import { createHash } from "node:crypto";
import type { HelperStatus } from "@ocw/contracts";
import { helperBatches as B, taskHelpers as H, type Tx, tenantOf, backgroundExecutions as X } from "@ocw/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Core } from "../../core";
import { usageOf } from "../bot-capabilities";
import type { BotTaskRow } from "./tasks";

export type HelperRow = typeof H.$inferSelect;
export const MAX_HELPERS = 5;
export const MAX_HELPER_TURNS = 5;
export const activeHelper = (s: HelperStatus) =>
  s === "queued" || s === "running" || s === "waiting" || s === "approval";
export const helperReply = (h: HelperRow) => ({ ok: true as const, helperId: h.id, status: h.status });

/** A stable private event for this helper and no other ordinal. The queue
 * only names the helper. Re-delivery derives the same execution id. */
export function helperEventId(helperId: string, ordinal: number) {
  if (!Number.isInteger(ordinal) || ordinal < 1 || ordinal > MAX_HELPER_TURNS)
    throw new Error("Invalid helper generation");
  const hash = createHash("sha256").update(`ocw.helper.v1/${helperId}/${ordinal}`).digest();
  hash[6] = ((hash[6] ?? 0) & 15) | 128;
  hash[8] = ((hash[8] ?? 0) & 63) | 128;
  const hex = hash.subarray(0, 16).toString("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}
export async function taskHelpers(tx: Tx, taskId: string, lock = false) {
  const q = tx.select().from(H).where(eq(H.taskId, taskId)).orderBy(H.slot).limit(MAX_HELPERS);
  return lock ? q.for("update") : q;
}

/** Include admitted siblings only in the task's durable turnsUsed counter.
 * Outstanding sends to a running child need one future event as a group.
 * Always save one ordinary turn to let the parent report the result. */
export async function roomForHelper(tx: Tx, task: BotTaskRow, dailyLimit: number, extra = 1) {
  const slots = await taskHelpers(tx, task.id);
  const running = await tx
    .select({ id: X.helperId })
    .from(X)
    .where(and(eq(X.taskId, task.id), inArray(X.state, ["queued", "claimed"])));
  const count = slots.filter(
    (h) =>
      h.status === "queued" ||
      h.status === "approval" ||
      (h.status === "running" && h.mailbox.length > 0) ||
      running.some((x) => x.id === h.id),
  ).length;
  const turns = count + extra + 1;
  if (task.turnsUsed + turns > task.maxTurns || new Date(task.deadlineAt) <= new Date()) return false;
  const usage = await usageOf(tx, task.agentId, dailyLimit);
  return usage.today + turns <= dailyLimit;
}
export async function queueHelper(tx: Tx, core: Core, h: HelperRow) {
  const { organizationId, userId } = tenantOf(tx);
  if (h.status !== "queued" || h.userId !== userId || h.organizationId !== organizationId)
    throw new Error("Invalid queued helper");
  const eventId = helperEventId(h.id, h.sequence);
  await core.jobs.sendInTx(tx, "background.helper", { organizationId, helperId: h.id });
  await core.audit.record(tx, {
    action: "background.helper_queued",
    actorKind: "agent",
    actorId: h.agentId,
    agentId: h.agentId,
    userId,
    resourceType: "task_helper",
    resourceId: h.id,
    metadata: {
      taskId: h.taskId,
      eventId,
      parentEventId: h.parentEventId,
      ordinal: h.sequence,
      slot: h.slot,
    },
  });
}

export async function helperBarrier(tx: Tx, task: BotTaskRow) {
  if (!task.helpersAttached || task.kind !== "task") return null;
  // A launch raced the initial lookup. Leave the wake to its owning job.
  if (tenantOf(tx).userId !== task.requesterUserId) return "open";
  const [batch] = await tx
    .select()
    .from(B)
    .where(and(eq(B.taskId, task.id), isNull(B.consumedAt)))
    .for("update");
  if (!batch) return null;
  return batch.readyAt ? "ready" : "open";
}
