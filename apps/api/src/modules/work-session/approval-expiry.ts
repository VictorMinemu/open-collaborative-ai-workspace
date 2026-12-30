import { browserToolFromName } from "@ocw/contracts";
import {
  deviceCommands,
  devices,
  type Tx,
  tenantOf,
  workApprovals,
  workSessionAllowances,
  workSessionRetirements,
  workSessions,
} from "@ocw/db";
import { and, asc, eq, gt, inArray, isNull, type SQL, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { observeOrganizationAccess, type PermissionService } from "../organization";
import { sessionAdmission } from "./admission";
import { browserApproverRule, browserRequestOf } from "./browser-grant";
import { sessionFacts } from "./facts";
import type { SessionRow, StoredApprovalRequest, WorkSessionDeps, WorkSessionService } from "./service";
import { ACTIVE_STATES } from "./states";

type Approval = typeof workApprovals.$inferSelect;
type Retirement = typeof workSessionRetirements.$inferSelect;
type Source = { grant: typeof workSessionAllowances.$inferSelect; approval: Approval };
const actorFor = (s: SessionRow) =>
  and(
    eq(workSessionAllowances.organizationId, s.organizationId),
    eq(workSessionAllowances.workSessionId, s.id),
    eq(workSessionAllowances.deviceId, s.deviceId),
    isNull(workSessionAllowances.revokedAt),
  );

/** The human who actually granted the action must still be able to see and approve it. */
export async function approvalActorState(
  tx: Tx,
  perms: PermissionService,
  s: SessionRow,
  row: Approval,
): Promise<"current" | "revoked" | "unknown"> {
  const userId = row.decidedBy;
  if (
    !userId ||
    row.tool !== row.request.tool ||
    row.organizationId !== s.organizationId ||
    row.workSessionId !== s.id ||
    row.deviceId !== s.deviceId ||
    !row.attemptId ||
    !row.decidedAt ||
    !row.deadline ||
    Date.parse(row.decidedAt) > Date.parse(row.deadline) ||
    (s.folderPreparationId && userId !== s.createdBy)
  )
    return "revoked";
  const actor = { kind: "user" as const, userId };
  const facts = await sessionFacts(tx, userId, s, row.request.tool);
  if (
    !(await perms.decide(tx, actor, "work_session.read", facts)).allowed ||
    !(await perms.decide(tx, actor, "work_session.approve", facts)).allowed
  )
    return "revoked";
  const browser = await browserApproverRule(tx, s, row.request);
  if (browser !== "approve_permission" && browser.only !== userId) return "revoked";
  // Host consent is private to the caller. Recheck the actual author as the system
  // before any delivery or reuse. An unrelated reader cannot attest their consent.
  const caller = tenantOf(tx).userId;
  if (row.decision === "deny") return "current";
  if (caller !== null && caller !== userId) return "unknown";
  return (await sessionAdmission(tx, perms, s, userId)) === "allowed" ? "current" : "revoked";
}

/** Browser grants are narrower than ordinary tools. Explicit site, sign-in
 * and administrator prompts cannot be widened by a same-named tool. */
export function sameApprovalScope(source: Approval, next: Approval) {
  if (
    source.tool !== next.tool ||
    source.workSessionId !== next.workSessionId ||
    source.organizationId !== next.organizationId ||
    source.deviceId !== next.deviceId ||
    source.deviceGeneration !== next.deviceGeneration
  )
    return false;
  const from = browserRequestOf((source.request as StoredApprovalRequest).browser);
  const to = browserRequestOf((next.request as StoredApprovalRequest).browser);
  if (from || to)
    return (
      from?.kind === "host" &&
      to?.kind === "host" &&
      from.origin === to.origin &&
      from.tool === to.tool &&
      from.tool === source.tool
    );
  const short = browserToolFromName(next.request.tool);
  return !short || short === next.request.tool;
}

export async function pendingRetirement(tx: Tx, s: SessionRow) {
  const [pending] = await tx
    .select()
    .from(workSessionRetirements)
    .where(
      and(
        eq(workSessionRetirements.organizationId, s.organizationId),
        eq(workSessionRetirements.workSessionId, s.id),
        eq(workSessionRetirements.deviceId, s.deviceId),
        isNull(workSessionRetirements.confirmedAt),
      ),
    )
    .limit(1);
  return pending;
}

/** Whether a "session" answer of before v0.7 may have reached the provider itself. Since then every answer is sent for
 * one call: what is allowed for the session lives in `work_session_allowances` alone. */
async function legacyAnswer(tx: Tx, s: SessionRow, where?: SQL) {
  const [previous] = await tx
    .select({ id: workApprovals.id })
    .from(workApprovals)
    .where(
      and(
        eq(workApprovals.organizationId, s.organizationId),
        eq(workApprovals.workSessionId, s.id),
        eq(workApprovals.decision, "session"),
        isNull(workApprovals.attemptId),
        where,
      ),
    )
    .limit(1);
  return !!previous;
}

/** The same, of a process that nobody asked to stop since. */
const legacyInstance = (tx: Tx, s: SessionRow) =>
  legacyAnswer(
    tx,
    s,
    sql`not exists (select from app.work_session_retirements r where r.organization_id=${s.organizationId} and r.work_session_id=${s.id} and r.device_id=${s.deviceId} and r.created_at>=coalesce(${workApprovals.decidedAt},${workApprovals.createdAt}))`,
  );

/** Session row is locked. Dismissing one cached grant must retire the whole provider instance.
 * Recreate only after proof of teardown. Revocations and the stop share one transaction. */
export async function reconcileAllowances(
  tx: Tx,
  deps: WorkSessionDeps,
  s: SessionRow,
  gone = false,
): Promise<{ pending?: Retirement; live: Source[] }> {
  const pending = await pendingRetirement(tx, s);
  if (pending) return { pending, live: [] };
  const sources = await tx
    .select({ grant: workSessionAllowances, approval: workApprovals, command: deviceCommands })
    .from(workSessionAllowances)
    .innerJoin(
      workApprovals,
      and(
        eq(workApprovals.id, workSessionAllowances.approvalId),
        eq(workApprovals.organizationId, s.organizationId),
        eq(workApprovals.workSessionId, s.id),
      ),
    )
    .leftJoin(
      deviceCommands,
      and(
        eq(deviceCommands.organizationId, s.organizationId),
        eq(deviceCommands.workSessionId, s.id),
        eq(deviceCommands.id, workApprovals.decisionCommandId),
      ),
    )
    .where(actorFor(s))
    .orderBy(asc(workSessionAllowances.createdAt));
  const legacy = await legacyInstance(tx, s);
  if (!legacy && !sources.length) return { live: [] };
  const [device] = await tx
    .select({ generation: devices.keyGeneration, revoked: devices.revokedAt })
    .from(devices)
    .where(and(eq(devices.organizationId, s.organizationId), eq(devices.id, s.deviceId)));
  const generation = sources[0]?.grant.deviceGeneration || device?.generation;
  // ADR-0104 transition mode: an unbound (v0.6.8 token) device has no approval generation to retire, holds no
  // signed allowance (`sources` is empty) and restarted every provider process when it updated. Its pre-upgrade
  // session approvals stay historical, as on v0.6.8. Throwing here dropped every hello of such a device.
  if (!generation && device && !device.generation && !sources.length) return { live: [] };
  if (!generation) throw Error("Missing approval generation");
  let revoke = legacy || gone || !!device?.revoked || !device?.generation;
  for (const { grant, approval, command } of sources) {
    if (revoke) break;
    revoke =
      grant.deviceGeneration !== device?.generation ||
      grant.grantedBy !== approval.decidedBy ||
      grant.tool !== approval.tool ||
      approval.status !== "approved" ||
      approval.decision !== "session" ||
      !command ||
      command.kind !== "approval.resolve" ||
      command.deviceId !== s.deviceId ||
      command.status === "failed" ||
      command.payload.approvalId !== approval.id ||
      command.payload.decision !== "once" ||
      (await approvalActorState(tx, deps.perms, s, approval)) === "revoked";
  }
  // Only a system transaction can attest every source. A policy editor can
  // revoke grants, but cannot use or replay them on another person's behalf.
  if (!revoke) return { live: tenantOf(tx).userId === null ? sources : [] };
  return { pending: await requestRetirement(tx, deps, s, generation, { legacy }), live: [] };
}

/** Session row is locked. Ask the device to prove that the session's process is gone, and withdraw every allowance it
 * held. Until the proof arrives the session's events are dropped and nothing starts (`pendingRetirement`). */
export async function requestRetirement(
  tx: Tx,
  deps: WorkSessionDeps,
  s: SessionRow,
  generation: number,
  detail: { legacy?: boolean; reason?: "runtime_switch" | "credential" } = {},
): Promise<Retirement> {
  const commandId = await deps.hub.enqueue(tx, {
    deviceId: s.deviceId,
    workSessionId: s.id,
    kind: "session.stop",
    payload: { retireApprovalGeneration: generation },
  });
  const [record] = await tx
    .insert(workSessionRetirements)
    .values({
      organizationId: s.organizationId,
      deviceId: s.deviceId,
      workSessionId: s.id,
      deviceGeneration: generation,
      commandId,
    })
    .returning();
  if (!record) throw Error("Missing retirement");
  const revoked = await tx
    .update(workSessionAllowances)
    .set({
      revokedAt: sql`clock_timestamp()`,
      revokedBy: tenantOf(tx).userId,
      retirementCommandId: commandId,
    })
    .where(actorFor(s))
    .returning();
  for (const grant of revoked)
    await deps.audit.record(tx, {
      action: "work_approval.revoked",
      actorKind: "system",
      resourceType: "work_approval",
      resourceId: grant.approvalId,
      userId: grant.grantedBy,
      deviceId: s.deviceId,
      sessionId: s.id,
      metadata: { commandId, deviceGeneration: generation },
    });
  await deps.audit.record(tx, {
    action: "work_session.retirement_requested",
    actorKind: "system",
    resourceType: "work_session",
    resourceId: s.id,
    deviceId: s.deviceId,
    sessionId: s.id,
    metadata: { commandId, deviceGeneration: generation, legacy: false, ...detail },
  });
  return record;
}

export async function confirmRetirement(
  tx: Tx,
  deps: WorkSessionDeps,
  s: SessionRow,
  pending: Retirement,
  source: "inventory" | "command" | "ended",
  /** The next process can open the conversation of the one that is gone. */
  resumable = false,
) {
  const [confirmed] = await tx
    .update(workSessionRetirements)
    .set({ confirmedAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(workSessionRetirements.organizationId, s.organizationId),
        eq(workSessionRetirements.workSessionId, s.id),
        eq(workSessionRetirements.deviceId, s.deviceId),
        eq(workSessionRetirements.commandId, pending.commandId),
        eq(workSessionRetirements.deviceGeneration, pending.deviceGeneration),
        isNull(workSessionRetirements.confirmedAt),
      ),
    )
    .returning();
  if (!confirmed) throw Error("Approval retirement changed");
  if (source !== "command") await deps.hub.supersedeCommands(tx, s.deviceId, [pending.commandId]);
  // A launch awaiting its receipt can still contain the obsolete provider
  // conversation. It cannot serve as the replacement after either kind of proof.
  const stale = await tx
    .select({ id: deviceCommands.id })
    .from(deviceCommands)
    .where(
      and(
        eq(deviceCommands.organizationId, s.organizationId),
        eq(deviceCommands.deviceId, s.deviceId),
        eq(deviceCommands.workSessionId, s.id),
        inArray(deviceCommands.kind, ["session.start", "session.configure", "approval.resolve"]),
        inArray(deviceCommands.status, ["pending", "sent"]),
      ),
    );
  await deps.hub.supersedeCommands(
    tx,
    s.deviceId,
    stale.map((row) => row.id),
  );
  // Leave the cloud history intact. The allowances were the process's, never the conversation's: they are withdrawn, the
  // next process asks again, and the session goes on in its conversation (ADR-0200). Only an answer of before v0.7 may
  // be in it. A process replaced for its credential (ADR-0178) held nothing else.
  const keep = s.relaunch === pending.commandId || (resumable && !(await legacyAnswer(tx, s)));
  const runtimeSessionId = keep ? s.runtimeSessionId : null;
  await tx
    .update(workSessions)
    .set({ runtimeSessionId, mcpGeneration: null, relaunch: null })
    .where(and(eq(workSessions.organizationId, s.organizationId), eq(workSessions.id, s.id)));
  s.relaunch = null;
  s.runtimeSessionId = runtimeSessionId;
  s.mcpGeneration = null;
  await deps.audit.record(tx, {
    action: "work_session.retired",
    ...(source === "ended"
      ? { actorKind: "system" as const }
      : { actorKind: "device" as const, actorId: s.deviceId }),
    resourceType: "work_session",
    resourceId: s.id,
    deviceId: s.deviceId,
    sessionId: s.id,
    metadata: { commandId: pending.commandId, deviceGeneration: pending.deviceGeneration, source },
  });
}

async function scan(tx: Tx, svc: WorkSessionService, after?: string) {
  const organizationId = tenantOf(tx).organizationId;
  const items = await tx
    .select({ id: workSessions.id })
    .from(workSessions)
    .where(
      and(
        eq(workSessions.organizationId, organizationId),
        after ? gt(workSessions.id, after) : undefined,
        sql`(
      exists(select from app.work_approvals a where a.organization_id=${organizationId} and a.work_session_id=${workSessions.id} and
        (a.status='pending' or (a.decision='session' and a.attempt_id is null and not exists (select from app.work_session_retirements r where r.organization_id=a.organization_id and r.work_session_id=a.work_session_id and r.created_at>=coalesce(a.decided_at,a.created_at)))))
      or exists(select from app.device_commands c where c.organization_id=${organizationId} and c.work_session_id=${workSessions.id}
        and c.kind='approval.resolve' and c.status in ('pending','sent'))
      or exists(select from app.work_session_allowances a where a.organization_id=${organizationId} and a.work_session_id=${workSessions.id} and a.revoked_at is null))`,
      ),
    )
    .orderBy(asc(workSessions.id))
    .limit(32);
  for (const { id } of items) {
    const s = await svc.lock(tx, id);
    if (s && s.organizationId === organizationId && ACTIVE_STATES.includes(s.status))
      await svc.reconcileApprovals(tx, s);
  }
  return items.length === 32 ? items.at(-1)?.id : undefined;
}

export function registerApprovalExpiry(core: Core, svc: WorkSessionService) {
  observeOrganizationAccess(core, async (tx) => {
    let after: string | undefined;
    do {
      after = await scan(tx, svc, after);
    } while (after);
  });
  core.jobs.schedule("work_session.approval_scan", "* * * * *");
  core.jobs.work("work_session.approval_scan", async () => {
    let cursor: string | null = null;
    for (;;) {
      const due: { rows: { organization_id: string }[] } = await core.db.pool.query(
        "select organization_id from app.due_work_approval_orgs($1::uuid)",
        [cursor],
      );
      for (const { organization_id: organizationId } of due.rows) {
        cursor = organizationId;
        let after: string | undefined;
        do {
          after = await core.db.withTenant({ organizationId, userId: null }, (tx) => scan(tx, svc, after));
        } while (after);
      }
      if (due.rows.length < 100) return;
    }
  });
}
