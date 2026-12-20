import { type NoticeKind, type NoticeRecovery, type RecoveryTarget, recoveryName } from "@ocw/contracts";
import {
  automations as A,
  agents,
  backgroundFailures as F,
  automationRuns as R,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict } from "../../lib/errors";
import { recoveryConnections } from "../connectors";
import type { PermissionService } from "../organization";
import type { AutomationRow } from "./actions";
import { decideRunAuthority, localDayStart } from "./budget";
import { classifyFailure, failureAction } from "./failure-action";
import { checkAutomationModel, storedModel } from "./model";

type Ref = { key: string; kind: NoticeKind; automationId: string; agentId: string; runId: string | null };
const DAY = 86400000;
function reset(now: Date, zone: string) {
  // Step past local midnight even on a 25-hour day, then calculate
  // midnight using the automation's own budget calendar.
  const start = localDayStart(now, zone);
  return localDayStart(new Date(start.getTime() + 30 * 3600000), zone).toISOString();
}

/** Read only the caller's own work. Bind an immutable run before choosing a
 * destination. A missed one-off or daily cap predating failure records has
 * no failure ID, and may still lead to the authorized history or limit. */
export async function automationRecovery(
  tx: Tx,
  perms: PermissionService,
  refs: readonly Ref[],
  now = new Date(),
) {
  const result = new Map<string, NoticeRecovery>();
  const { userId } = tenantOf(tx);
  if (!userId || !refs.length) return result;
  const work = await tx
    .select({ row: A, scope: agents.scope })
    .from(A)
    .innerJoin(agents, and(eq(agents.id, A.agentId), isNull(agents.deletedAt)))
    .where(
      and(
        eq(A.runAsUserId, userId),
        eq(A.createdBy, userId),
        inArray(
          A.id,
          refs.map((r) => r.automationId),
        ),
      ),
    );
  const runIds = refs.flatMap((r) => (r.runId ? [r.runId] : []));
  const runs = runIds.length
    ? await tx
        .select({ id: R.id, automationId: R.automationId, reason: R.reason, failure: F })
        .from(R)
        .leftJoin(F, and(eq(F.runId, R.id), eq(F.userId, userId)))
        .where(
          and(
            inArray(R.id, runIds),
            inArray(
              R.automationId,
              work.map((a) => a.row.id),
            ),
          ),
        )
    : [];
  const connections = await recoveryConnections(
    tx,
    perms,
    runs.flatMap((r) => (r.failure ? [r.failure] : [])),
  );
  for (const { row, scope } of work) {
    if (!(await decideRunAuthority(tx, perms, row)).ok) continue;
    const target: RecoveryTarget =
      scope === "personal" && row.triggerKind === "schedule"
        ? { kind: "scheduled", automationId: row.id, agentId: row.agentId }
        : { kind: "automation", automationId: row.id };
    const label = recoveryName.safeParse(row.name);
    for (const ref of refs) {
      if (ref.automationId !== row.id || ref.agentId !== row.agentId) continue;
      const run = runs.find((r) => r.id === ref.runId && r.automationId === row.id);
      if (ref.runId && !run) continue;
      const f = run?.failure;
      const cause =
        f?.cause ??
        (ref.kind === "automation.model_refused"
          ? "model_not_allowed"
          : ref.kind === "automation.budget_hit"
            ? "budget_exhausted"
            : classifyFailure(run?.reason ?? row.pausedReason));
      const connection = f ? connections.get(f.id) : undefined;
      if (f?.connectionId && !connection) continue;
      const canResume =
        row.status !== "active" &&
        row.consecutiveFailures > 0 &&
        !row.endedAt &&
        !f?.repairedAt &&
        connection?.connected === true;
      const proof = failureAction(cause, {
        target,
        work: label.success ? label.data : undefined,
        connection,
        canResume,
        ...(cause === "budget_exhausted" && run?.reason !== "hourly_cap"
          ? {
              resetAt:
                run?.reason === "agent_daily_limit"
                  ? new Date((Math.floor(now.getTime() / DAY) + 1) * DAY).toISOString()
                  : reset(now, row.timeZone ?? "UTC"),
            }
          : {}),
      });
      if (proof) result.set(ref.key, proof);
    }
  }
  return result;
}

const blocked = () =>
  conflict("This automation still needs attention. Check its source before resuming.", "recovery_required");

/** Called with the owning automation locked. The active failure streak is a
 * terminal-order suffix, including timeouts and excluding neutral skips.
 * A manual pause cannot be used to forget an unresolved breaker episode. */
export async function checkResume(tx: Tx, core: Core, perms: PermissionService, row: AutomationRow) {
  if (!row.consecutiveFailures) return;
  if (row.runAsUserId !== tenantOf(tx).userId || !(await decideRunAuthority(tx, perms, row)).ok)
    throw blocked();
  const recent = tx
    .select({ id: R.id })
    .from(R)
    .where(and(eq(R.automationId, row.id), inArray(R.status, ["failed", "no_reply"])))
    .orderBy(desc(R.updatedAt), desc(R.id))
    .limit(row.consecutiveFailures);
  const failures = await tx
    .select()
    .from(F)
    .where(and(eq(F.automationId, row.id), inArray(F.runId, recent), isNull(F.repairedAt)))
    .orderBy(F.id)
    .for("update");
  if (
    (row.pausedReason === "connection_lost" || row.pausedReason === "managed_connection_lost") &&
    !failures.some((f) => f.connectionId)
  )
    throw blocked();
  const connections = await recoveryConnections(tx, perms, failures, true);
  if (failures.some((f) => f.connectionId && !connections.get(f.id)?.connected)) throw blocked();
  const model = storedModel(row);
  if (model && !(await checkAutomationModel(core, tx, { agentId: row.agentId, model })).ok) throw blocked();
  if (failures.length)
    await tx
      .update(F)
      .set({ repairedAt: sql`now()` })
      .where(
        inArray(
          F.id,
          failures.map((f) => f.id),
        ),
      );
}
