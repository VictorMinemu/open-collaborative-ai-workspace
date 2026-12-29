import { createHmac, randomUUID } from "node:crypto";
import {
  ClientKind,
  CreateWorkSessionRequest,
  canonicalJson,
  Id,
  IsoDateTime,
  type IssueWorkHostGrant,
  modeWithin,
  type PermissionMode,
  type RevokeWorkHostGrant,
  type RuntimeId,
  SessionAudienceInput,
  WorkAdmissionReview,
  WorkAdmissionStatus,
  type WorkHostGrant,
  type WorkLaunchStatus,
  WorkPromptOrigin,
  WorkSessionDraft,
} from "@ocw/contracts";
import {
  auditEvents,
  devices,
  orgMembers,
  orgUnits,
  projects,
  type Tx,
  tenantOf,
  withSavepoint,
  workHostGrants,
  workLaunchReviews,
  workProjectRepos,
  workProjectTeams,
  workSessionAdmissions,
  workSessions,
} from "@ocw/db";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { safeEqual } from "../../lib/crypto";
import { badRequest, conflict, HttpError, notFound } from "../../lib/errors";
import { closeHostRequestNotice, openHostRequestNotice } from "../../lib/notices";
import { type DeviceCommandRow, deviceFacts, loadDeviceAccess } from "../device";
import { orgResource, type PermissionService } from "../organization";
import { sessionFacts } from "./facts";
import { closeAdmissionReview } from "./launch-review";
import { isProjectArchived } from "./projects";
import { lockPromptOperation, type PromptSource } from "./prompt-identity";
import type { ProposalStartOptions } from "./proposal-starts";
import type { WorkSessionActor, WorkSessionStartDeps, WorkSessionStartResult } from "./start";
import { audienceTarget, projectAccessDenial } from "./visibility";

type Request = typeof workSessionAdmissions.$inferSelect;
type Receipt = Pick<Request, "id" | "sessionId" | "requesterId" | "deviceId" | "state">;
type Scope = Pick<
  Request,
  "deviceId" | "ownerUserId" | "keyGeneration" | "projectId" | "runtime" | "permissionMode"
>;
type Grant = { id: string; revision: number; max_mode: PermissionMode };
type Launch = Scope & {
  organizationId: string;
  requesterId: string;
  operationId: string;
  fingerprint: string;
  firstPromptId: string | null;
};

const missing = () => notFound("Request not found");
function requester(tx: Tx) {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) throw missing();
  return { organizationId, requesterId: userId };
}

// A system expiration and a reviewing owner cannot read another person's draft.
// Reuse only allowlisted evidence from the original append-only audit event.
const PendingPrompt = z.object({
  operationId: Id,
  promptId: Id,
  createdAt: IsoDateTime,
  clientKind: ClientKind,
  originSource: WorkPromptOrigin,
  originDeviceId: Id.nullable(),
});

async function priorPrompt(tx: Tx, r: Receipt) {
  const rows = await tx
    .select({ metadata: auditEvents.metadata })
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.organizationId, tenantOf(tx).organizationId),
        eq(auditEvents.action, "work_admission.pending"),
        eq(auditEvents.resourceType, "work_admission"),
        eq(auditEvents.resourceId, r.id),
        eq(auditEvents.sessionId, r.sessionId),
        eq(auditEvents.deviceId, r.deviceId),
        eq(auditEvents.userId, r.requesterId),
        eq(auditEvents.actorId, r.requesterId),
      ),
    )
    .limit(2);
  if (rows.length !== 1) return;
  const parsed = PendingPrompt.safeParse(rows[0]?.metadata);
  return parsed.success ? parsed.data : undefined;
}

async function audit(tx: Tx, core: Pick<Core, "audit">, r: Receipt, pending?: z.infer<typeof PendingPrompt>) {
  const actor = tenantOf(tx).userId;
  const instruction =
    pending ??
    (["rejected", "withdrawn", "expired", "failed"].includes(r.state) ? await priorPrompt(tx, r) : undefined);
  await core.audit.record(tx, {
    action: `work_admission.${r.state}`,
    actorKind: actor ? "user" : "system",
    actorId: actor ?? null,
    userId: r.requesterId,
    resourceType: "work_admission",
    resourceId: r.id,
    sessionId: r.sessionId,
    deviceId: r.deviceId,
    ...(pending ? { clientKind: pending.clientKind } : {}),
    metadata: {
      requesterId: r.requesterId,
      ...(instruction
        ? {
            ...instruction,
            authorUserId: r.requesterId,
            executionDeviceId: r.deviceId,
            workSessionId: r.sessionId,
            requestedMode: "queue",
            executionMode: null,
            status: r.state,
          }
        : {}),
    },
  });
}

// Scope the digest to one principal and operation. Never retain a plain digest of a short prompt.
function fingerprint(
  tx: Tx,
  core: WorkSessionStartDeps["core"],
  input: CreateWorkSessionRequest,
  operationId: string,
) {
  let canonical: string;
  try {
    // PostgreSQL normalizes UUIDs. Keep the original spelling in the signed
    // request so a reservation can be replayed without changing its payload.
    canonical = canonicalJson({ ...requester(tx), operationId: input.operationId ?? operationId, input });
  } catch {
    throw badRequest("Invalid launch request");
  }
  return createHmac("sha256", core.env.OCW_ENCRYPTION_KEY)
    .update("ocw.work-admission.v1\0")
    .update(canonical)
    .digest("hex");
}

function draft(row: Pick<Request, "id" | "sessionId" | "state" | "revision" | "expiresAt">) {
  return WorkSessionDraft.parse({
    requestId: row.id,
    sessionId: row.sessionId,
    state: row.state,
    revision: row.revision,
    expiresAt: new Date(row.expiresAt).toISOString(),
  });
}

type Lookup = { requestId: string } | { operationId: string };

async function readableSessionId(tx: Tx, perms: PermissionService, sessionId: string) {
  const { organizationId, requesterId } = requester(tx);
  const [session] = await tx
    .select({ id: workSessions.id, deviceId: workSessions.deviceId, createdBy: workSessions.createdBy })
    .from(workSessions)
    .where(and(eq(workSessions.organizationId, organizationId), eq(workSessions.id, sessionId)));
  if (!session) return null;
  const decision = await perms.decide(
    tx,
    { kind: "user", userId: requesterId },
    "work_session.read",
    await sessionFacts(tx, requesterId, session),
  );
  return decision.allowed ? session.id : null;
}

/** GET only. Never let a consumed review bypass the fingerprint check on a create retry. */
export async function launchStatus(
  tx: Tx,
  perms: PermissionService,
  operationId: string,
): Promise<WorkLaunchStatus | null> {
  const admission = await admissionStatus(tx, perms, { operationId });
  if (admission) return admission;
  const { organizationId, requesterId } = requester(tx);
  const r = workLaunchReviews;
  const [review] = await tx
    .select({ sessionId: r.sessionId, operationId: r.operationId })
    .from(r)
    .innerJoin(
      orgMembers,
      and(eq(orgMembers.organizationId, r.organizationId), eq(orgMembers.userId, r.requesterId)),
    )
    .where(
      and(
        eq(r.organizationId, organizationId),
        eq(r.requesterId, requesterId),
        eq(r.operationId, operationId),
        eq(r.state, "consumed"),
        isNull(orgMembers.deactivatedAt),
      ),
    );
  if (!review) return null;
  const activeSessionId = await readableSessionId(tx, perms, review.sessionId);
  return activeSessionId ? { operationId: review.operationId, state: "activated", activeSessionId } : null;
}

/** No lock or transition on a read. A deadline hides eligibility even before the maintenance tick. */
export async function admissionStatus(
  tx: Tx,
  perms: PermissionService,
  lookup: Lookup,
  digest?: string,
): Promise<WorkAdmissionStatus | null> {
  const { organizationId, requesterId } = requester(tx);
  const a = workSessionAdmissions;
  const [row] = await tx
    .select({
      id: a.id,
      sessionId: a.sessionId,
      revision: a.revision,
      expiresAt: a.expiresAt,
      state: sql<
        Request["state"]
      >`case when ${a.state} in ('pending','accepted','promoting') and ${a.expiresAt}<=clock_timestamp()
          then 'expired' else ${a.state} end`,
      fingerprint: a.fingerprint,
    })
    .from(a)
    .innerJoin(
      orgMembers,
      and(eq(orgMembers.organizationId, a.organizationId), eq(orgMembers.userId, a.requesterId)),
    )
    .where(
      and(
        eq(a.organizationId, organizationId),
        eq(a.requesterId, requesterId),
        isNull(orgMembers.deactivatedAt),
        "requestId" in lookup ? eq(a.id, lookup.requestId) : eq(a.operationId, lookup.operationId),
      ),
    );
  if (!row) return null;
  if (digest !== undefined && !safeEqual(digest, row.fingerprint))
    throw conflict("The operation was already used for a different request.", "admission_operation_changed");
  const status = draft(row);
  if (row.state === "activated") {
    const activeSessionId = await readableSessionId(tx, perms, row.sessionId);
    if (activeSessionId) return WorkAdmissionStatus.parse({ ...status, activeSessionId });
  }
  return status;
}

/** Held to commit so two identical submissions cannot select accounts or allocate sessions in parallel. */
export async function recoverLaunch(tx: Tx, deps: WorkSessionStartDeps, input: CreateWorkSessionRequest) {
  const id = input.operationId;
  if (!id) return null;
  await lockPromptOperation(tx, id);
  const prior = await admissionStatus(
    tx,
    deps.perms,
    { operationId: id },
    fingerprint(tx, deps.core, input, id),
  );
  if (!prior) return null;
  if (prior.activeSessionId) {
    const session = await deps.svc.session(tx, prior.activeSessionId);
    if (session) return { ok: true as const, session };
  }
  const { activeSessionId: _, ...receipt } = prior;
  return { ok: true as const, draft: receipt };
}

async function verifiedHost(tx: Tx, scope: Pick<Scope, "deviceId" | "ownerUserId" | "keyGeneration">) {
  const [current] = await tx
    .select({
      id: devices.id,
      ownerUserId: devices.ownerUserId,
      revokedAt: devices.revokedAt,
      shared: devices.shared,
      shareMaxMode: devices.shareMaxMode,
    })
    .from(devices)
    .innerJoin(
      orgMembers,
      and(eq(orgMembers.organizationId, devices.organizationId), eq(orgMembers.userId, devices.ownerUserId)),
    )
    .where(
      and(
        eq(devices.id, scope.deviceId),
        eq(devices.ownerUserId, scope.ownerUserId),
        eq(devices.keyGeneration, scope.keyGeneration),
        eq(devices.identityState, "bound"),
        isNull(devices.revokedAt),
        isNull(orgMembers.deactivatedAt),
      ),
    )
    .for("share");
  return current;
}

async function ownerCanUse(
  tx: Tx,
  perms: PermissionService,
  current: NonNullable<Awaited<ReturnType<typeof verifiedHost>>>,
) {
  const owner = { kind: "user" as const, userId: current.ownerUserId };
  const access = await loadDeviceAccess(tx, owner.userId);
  return (await perms.decide(tx, owner, "device.use", deviceFacts(current, owner.userId, access))).allowed;
}

type HostGrantRow = typeof workHostGrants.$inferSelect;
function grantView(row: HostGrantRow): WorkHostGrant {
  const { id, deviceId, keyGeneration, runtime, maxMode, revision, projectId, teamUnitId } = row;
  return {
    id,
    deviceId,
    keyGeneration,
    runtime,
    maxMode,
    revision,
    scope: teamUnitId ? { kind: "team", projectId, teamId: teamUnitId } : { kind: "project", projectId },
  };
}

const grantMissing = () => notFound("Host permission not found");
const grantChanged = () => conflict("Host permission changed. Refresh the device.", "host_grant_changed");

/** Mutations serialize against signed delivery and the key-binding transaction. */
async function grantHost(tx: Tx, perms: PermissionService, deviceId: string, expectedGeneration?: number) {
  const { organizationId, requesterId: ownerUserId } = requester(tx);
  const query = tx
    .select({ keyGeneration: devices.keyGeneration })
    .from(devices)
    .where(
      and(
        eq(devices.id, deviceId),
        eq(devices.organizationId, organizationId),
        eq(devices.ownerUserId, ownerUserId),
        eq(devices.identityState, "bound"),
        isNull(devices.revokedAt),
      ),
    );
  const [device] = await (expectedGeneration === undefined ? query.for("share") : query.for("update"));
  if (!device || device.keyGeneration < 1) throw grantMissing();
  const host = await verifiedHost(tx, { ownerUserId, deviceId, keyGeneration: device.keyGeneration });
  if (!host || !(await ownerCanUse(tx, perms, host))) throw grantMissing();
  if (expectedGeneration !== undefined && device.keyGeneration !== expectedGeneration) throw grantChanged();
  const key = { organizationId, ownerUserId, deviceId, keyGeneration: device.keyGeneration };
  const active = and(
    eq(workHostGrants.deviceId, deviceId),
    eq(workHostGrants.ownerUserId, ownerUserId),
    eq(workHostGrants.organizationId, organizationId),
    eq(workHostGrants.keyGeneration, device.keyGeneration),
    isNull(workHostGrants.revokedAt),
  );
  return { key, active };
}

export async function hostGrants(tx: Tx, perms: PermissionService, deviceId: string) {
  const { key, active } = await grantHost(tx, perms, deviceId);
  const rows = await tx.select().from(workHostGrants).where(active).orderBy(workHostGrants.id);
  return { keyGeneration: key.keyGeneration, grants: rows.map(grantView) };
}

async function grantAudit(
  tx: Tx,
  deps: WorkSessionStartDeps,
  row: HostGrantRow,
  event: "created" | "revoked",
) {
  await deps.core.audit.record(tx, {
    action: `work_host_grant.${event}`,
    resourceType: "work_host_grant",
    resourceId: row.id,
    actorKind: "user",
    actorId: row.ownerUserId,
    userId: row.ownerUserId,
    deviceId: row.deviceId,
    metadata: { projectId: row.projectId, ...(row.teamUnitId ? { teamId: row.teamUnitId } : {}) },
  });
}

/** Retire this ID and its approvals. No later issue can revive it. */
async function retireGrant(
  tx: Tx,
  deps: WorkSessionStartDeps,
  active: ReturnType<typeof and>,
  grantId: string,
  revision: number,
) {
  const [grant] = await tx
    .select()
    .from(workHostGrants)
    .where(and(active, eq(workHostGrants.id, grantId)))
    .for("update");
  if (!grant) throw grantMissing();
  if (grant.revision !== revision) throw grantChanged();
  const [retired] = await tx
    .update(workHostGrants)
    .set({ revokedAt: sql`clock_timestamp()`, revision: revision + 1 })
    .where(and(active, eq(workHostGrants.id, grantId), eq(workHostGrants.revision, revision)))
    .returning();
  if (!retired) throw grantChanged();
  const { rows } = await tx.execute<{ session_id: string }>(sql`select session_id from
    app.work_revoked_grant_sessions(${grant.deviceId}::uuid,${grant.id}::uuid,${revision}::integer)
    order by session_id`);
  for (const { session_id } of rows) {
    const session = await deps.svc.lock(tx, session_id);
    if (session && session.deviceId === grant.deviceId)
      await deps.svc.withdrawHostGrant(tx, session, grant.ownerUserId);
  }
  await grantAudit(tx, deps, grant, "revoked");
}

export async function revokeHostGrant(
  tx: Tx,
  deps: WorkSessionStartDeps,
  deviceId: string,
  grantId: string,
  input: RevokeWorkHostGrant,
) {
  const { active } = await grantHost(tx, deps.perms, deviceId, input.keyGeneration);
  await retireGrant(tx, deps, active, grantId, input.expectedRevision);
}

export async function issueHostGrant(
  tx: Tx,
  deps: WorkSessionStartDeps,
  deviceId: string,
  input: IssueWorkHostGrant,
) {
  const { scope, runtime, maxMode } = input;
  const { projectId } = scope;
  const teamUnitId = scope.kind === "team" ? scope.teamId : null;
  // Ordinary starts take the repository lock before the device. Keep the same order.
  const [project] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.id, projectId),
        eq(projects.deviceId, deviceId),
        eq(projects.kind, "folder"),
        isNull(projects.folderPreparationId),
        isNull(projects.removedAt),
      ),
    )
    .for("share");
  if (!project) throw grantMissing();
  const { key, active } = await grantHost(tx, deps.perms, deviceId, input.keyGeneration);
  const [repo] = await tx
    .select({ unit: workProjectRepos.unitId })
    .from(workProjectRepos)
    .where(and(eq(workProjectRepos.projectId, projectId), eq(workProjectRepos.deviceId, deviceId)))
    .for("share");
  if (repo && (await isProjectArchived(tx, repo.unit))) throw grantMissing();
  if (teamUnitId) {
    if (!repo) throw grantMissing();
    const [team] = await tx
      .select({ id: orgUnits.id })
      .from(workProjectTeams)
      .innerJoin(orgUnits, eq(orgUnits.id, workProjectTeams.teamUnitId))
      .where(
        and(
          eq(workProjectTeams.projectUnitId, repo.unit),
          eq(orgUnits.id, teamUnitId),
          eq(orgUnits.kind, "team"),
        ),
      )
      .for("share");
    if (!team) throw grantMissing();
  }
  if ("grantId" in input) await retireGrant(tx, deps, active, input.grantId, input.expectedRevision);
  const [row] = await tx
    .insert(workHostGrants)
    .values({ ...key, projectId, teamUnitId, runtime, maxMode })
    .onConflictDoNothing()
    .returning();
  if (!row) throw grantChanged();
  await grantAudit(tx, deps, row, "created");
  return grantView(row);
}

/** Call with the session locked. The reviewer and the current author can differ
 * from the original requester. No draft or other principal's grant is read here. */
export async function sessionAdmission(
  tx: Tx,
  perms: PermissionService,
  s: typeof workSessions.$inferSelect,
  actor = s.createdBy,
  mode = s.permissionMode,
  launch: boolean | "review" = false,
): Promise<"allowed" | "legacy" | "blocked"> {
  const {
    rows: [gate],
  } = await tx.execute<{
    required: boolean;
    missing: boolean;
    eligible: boolean | null;
    ceiling: PermissionMode | null;
  }>(sql`select * from app.work_session_consent(${s.id}::uuid,${actor}::uuid)`);
  if (!gate) return "blocked";
  // A replay from Chat rechecks the destination even on the creator's own host.
  if (gate.required) {
    if (gate.missing) return "legacy";
    if (!gate.eligible || !modeWithin(mode, gate.ceiling)) return "blocked";
  } else if (launch !== "review") return "allowed";
  const target = await audienceTarget(tx, s.projectId);
  if (
    !target ||
    target.removed ||
    target.device.id !== s.deviceId ||
    !(await ownerCanUse(tx, perms, target.device))
  )
    return "blocked";
  if (
    target.unit &&
    ((await projectAccessDenial(tx, perms, actor, target.unit)) ||
      (launch && (await isProjectArchived(tx, target.unit.id))))
  )
    return "blocked";
  if (launch) {
    const resolver = await perms.usersDecider(tx, [actor]);
    const facts = await sessionFacts(tx, actor, s);
    const access = (await loadDeviceAccess(tx, actor)).onProject(s.projectId);
    if (
      !resolver.allowed([actor], "work_session.read", () => facts).length ||
      !resolver.allowed([actor], "work_session.create", () => orgResource()).length ||
      !resolver.allowed([actor], "device.use", () => deviceFacts(target.device, actor, access)).length
    )
      return "blocked";
  }
  return "allowed";
}

/** The only compatibility request is on an existing repository. A missing receipt
 * never becomes a reusable grant. Prior withdrawals and refusals remain final. */
export async function requestReattachment(
  tx: Tx,
  core: Pick<Core, "audit">,
  s: typeof workSessions.$inferSelect,
  missing = false,
) {
  const {
    rows: [request],
  } = await tx.execute<{ id: string }>(
    sql`select id from app.request_work_reattachment(${s.id}::uuid,${missing}::boolean)`,
  );
  if (request)
    await audit(tx, core, {
      id: request.id,
      sessionId: s.id,
      requesterId: s.createdBy,
      deviceId: s.deviceId,
      state: "pending",
    });
}

/** ADR-0140. A teammate's session older than its device's first signed identity predates ADR-0085, so it is
 * admitted once with no owner request. Today's checks must still let its creator launch it: otherwise nothing is
 * written, nobody is asked, and a later hello or prompt decides again. One audit event per admission, ids only.
 * "uncovered": the rule does not apply and ADR-0085 decides as before. */
export async function grandfatherSession(
  tx: Tx,
  deps: { audit: Core["audit"]; perms: PermissionService },
  s: typeof workSessions.$inferSelect,
  trigger: "hello" | "prompt",
): Promise<"admitted" | "refused" | "uncovered"> {
  return withSavepoint(
    tx,
    async (sp) => {
      const {
        rows: [row],
      } = await sp.execute<{ id: string }>(sql`select id from app.grandfather_work_session(${s.id}::uuid)`);
      if (!row) return "uncovered";
      if ((await sessionAdmission(sp, deps.perms, s, s.createdBy, s.permissionMode, true)) !== "allowed")
        return "refused";
      await deps.audit.record(sp, {
        action: "work_admission.grandfathered",
        actorKind: "system",
        actorId: null,
        userId: s.createdBy,
        resourceType: "work_admission",
        resourceId: row.id,
        sessionId: s.id,
        deviceId: s.deviceId,
        metadata: { requesterId: s.createdBy, trigger },
      });
      return "admitted";
    },
    (outcome) => outcome === "admitted",
  );
}

/** Private evidence attached to one prepared command. Never placed in a command payload. */
export type CommandAdmission = {
  id: string | null;
  revision: number;
  owner_id: string;
  generation: number;
  requester_id: string;
  author_id: string | null;
  project_id: string;
  unit_id: string | null;
  runtime: RuntimeId;
  permission_mode: PermissionMode;
  first_prompt_id: string | null;
  grant_id: string | null;
  grant_revision: number | null;
  max_mode: PermissionMode | null;
  eligible: boolean;
};

export async function commandAdmission(tx: Tx, cmd: DeviceCommandRow): Promise<CommandAdmission | undefined> {
  if (
    !cmd.workSessionId ||
    (cmd.kind === "approval.resolve" && cmd.payload.decision === "deny") ||
    ![
      "session.start",
      "prompt",
      "session.title",
      "session.configure",
      "session.file.write",
      "session.file.read",
      "diff.request",
      "approval.resolve",
    ].includes(cmd.kind)
  )
    return;
  const { rows } = await tx.execute<CommandAdmission>(
    sql`select * from app.work_command_admission(${cmd.deviceId}::uuid,${cmd.id}::uuid)`,
  );
  return rows[0];
}

/** The device and session are already locked. Re-read the receipt under its original grant,
 * then keep authority through the synchronous write. No private preparation runs here. */
export async function commandAdmissionCurrent(
  tx: Tx,
  perms: PermissionService,
  cmd: DeviceCommandRow,
  s: typeof workSessions.$inferSelect,
  prepared: CommandAdmission,
  mode: PermissionMode | undefined,
): Promise<boolean> {
  const current = await commandAdmission(tx, cmd);
  if (
    !current?.eligible ||
    canonicalJson(current) !== canonicalJson(prepared) ||
    s.projectId !== current.project_id ||
    s.deviceId !== cmd.deviceId ||
    s.runtime !== current.runtime
  )
    return false;
  const userId = current.author_id;
  if (!userId) return false;
  const deviceId = cmd.deviceId;
  const initialStart = cmd.kind === "session.start" && !cmd.payload.resumeRuntimeSessionId;
  const initialPrompt = cmd.kind === "prompt" && cmd.payload.promptId === current.first_prompt_id;
  if (
    (initialStart || initialPrompt) &&
    (userId !== current.requester_id ||
      s.createdBy !== userId ||
      s.permissionMode !== current.permission_mode ||
      mode !== current.permission_mode)
  )
    return false;
  if (!modeWithin(mode ?? s.permissionMode, current.max_mode ?? current.permission_mode)) return false;
  // Lock the device-specific grants and current unit memberships before resolving the cap.
  await tx.execute(sql`select 1 from app.device_grants where device_id=${deviceId} for share`);
  await tx.execute(sql`select 1 from app.project_grants where project_id=${s.projectId} for share`);
  await tx.execute(sql`select 1 from app.unit_memberships where user_id=${userId} for share`);
  const target = await audienceTarget(tx, s.projectId);
  if (
    !target ||
    target.removed ||
    target.device.id !== deviceId ||
    target.device.ownerUserId !== current.owner_id ||
    target.device.keyGeneration !== current.generation ||
    (target.unit?.id ?? null) !== current.unit_id ||
    (cmd.kind === "session.start" &&
      (cmd.payload.runtime !== s.runtime ||
        (cmd.payload.checkoutProjectId !== undefined && cmd.payload.checkoutProjectId !== s.projectId)))
  )
    return false;
  if (
    target.unit &&
    ((await projectAccessDenial(tx, perms, userId, target.unit)) ||
      (initialStart && (await isProjectArchived(tx, target.unit.id))))
  )
    return false;
  if (!(await ownerCanUse(tx, perms, target.device))) return false;
  // Later turns use authorTurn in this same transaction, including the bot layer and
  // the existing controller floor. They do not request a new launch as the sponsor.
  if (cmd.kind === "prompt" && !initialPrompt) return true;
  const facts = await sessionFacts(tx, userId, s);
  const access = (await loadDeviceAccess(tx, userId)).onProject(s.projectId);
  const resolver = await perms.usersDecider(tx, [userId]);
  const allowed = (
    grain: "work_session.create" | "work_session.read" | "work_session.prompt" | "device.use",
    resource: typeof facts,
  ) => resolver.allowed([userId], grain, () => resource).length === 1;
  return (
    allowed("work_session.read", facts) &&
    allowed("device.use", deviceFacts(target.device, userId, access)) &&
    (!initialStart || allowed("work_session.create", orgResource())) &&
    (!(initialPrompt || (initialStart && current.first_prompt_id)) || allowed("work_session.prompt", facts))
  );
}

/** ADR-0168: a service device its owner shared needs no second yes for a team project. The first start by somebody
 * else records the owner's ordinary standing permission, which they see and revoke like any other. */
async function ensureSharedHostGrants(tx: Tx, core: Pick<Core, "audit">, projectId: string) {
  const { rows } = await tx.execute<{
    id: string;
    owner_user_id: string;
    device_id: string;
    runtime: RuntimeId;
  }>(sql`select * from app.ensure_shared_host_grants(${projectId}::uuid)`);
  for (const row of rows)
    await core.audit.record(tx, {
      action: "work_host_grant.created",
      resourceType: "work_host_grant",
      resourceId: row.id,
      actorKind: "system",
      actorId: null,
      userId: row.owner_user_id,
      deviceId: row.device_id,
      metadata: { projectId, runtime: row.runtime, source: "shared_server" },
    });
}

/** Read the exact same host decision for review and launch. Only admission can create a draft. */
export async function currentWorkHostGrant(
  tx: Tx,
  { core, perms }: { core: Pick<Core, "audit">; perms: PermissionService },
  scope: Scope,
) {
  const current = await verifiedHost(tx, scope);
  if (!current) throw conflict("The host is unavailable.", "host_unavailable");
  const read = async () => {
    const { rows } = await tx.execute<Grant>(
      sql`select * from app.work_host_authority(${scope.projectId}::uuid,${scope.runtime})`,
    );
    return rows.find((g) => modeWithin(scope.permissionMode, g.max_mode));
  };
  const grant = await read();
  if (!(await ownerCanUse(tx, perms, current))) return undefined;
  if (grant) return grant;
  // A start at the same moment may have written it first: read again either way.
  await ensureSharedHostGrants(tx, core, scope.projectId);
  return read();
}

/** All project, sharing, audience and mode checks are independent and have already passed. */
export async function admitRemote(
  tx: Tx,
  { core, perms }: Pick<WorkSessionStartDeps, "core" | "perms">,
  input: CreateWorkSessionRequest,
  scope: Scope,
  visibility: SessionAudienceInput,
  allowDraft: boolean,
  operationId: string,
  source: PromptSource,
  reservation?: Pick<Request, "sessionId" | "createdAt" | "expiresAt">,
): Promise<{ draft: WorkSessionDraft } | { launch: Launch; grant: Grant }> {
  const actor = requester(tx);
  const grant = await currentWorkHostGrant(tx, { core, perms }, scope);
  // Throw through proposal savepoints so tentative votes, approval consumption and other writes roll back.
  if (!grant && !allowDraft) throw conflict("Host consent is required.", "host_consent_required");
  if (Boolean(input.origin) !== Boolean(reservation)) throw missing();
  const launch = {
    ...actor,
    ...reservation,
    ...scope,
    ...source,
    operationId,
    fingerprint: fingerprint(tx, core, input, operationId),
    firstPromptId: input.prompt || input.origin ? randomUUID() : null,
  };
  if (grant) return { launch, grant };
  const clientKind = source.clientKind;
  const intent = {
    ...input,
    // The admission constraint pairs the prompt key with a reserved ID. A
    // boolean records presence without duplicating any protected text. Older
    // decoders cannot mistake this for an ordinary start with a string prompt.
    ...(input.origin ? { prompt: true } : {}),
    _admission: { visibility, clientKind, binding: bindContext(core, launch, visibility, clientKind) },
  };
  const [row] = await tx
    .insert(workSessionAdmissions)
    .values({ ...launch, intent })
    .returning({
      id: workSessionAdmissions.id,
      createdAt: workSessionAdmissions.createdAt,
      sessionId: workSessionAdmissions.sessionId,
      state: workSessionAdmissions.state,
      revision: workSessionAdmissions.revision,
      expiresAt: workSessionAdmissions.expiresAt,
    });
  if (!row) throw new Error("Missing launch receipt");
  await audit(
    tx,
    core,
    { ...launch, ...row },
    launch.firstPromptId
      ? {
          ...source,
          operationId,
          promptId: launch.firstPromptId,
          createdAt: new Date(row.createdAt).toISOString(),
        }
      : undefined,
  );
  await askOwner(tx, core, { ...launch, id: row.id });
  return { draft: draft(row) };
}

/** ADR-0154: the owner of the device learns that someone waits for them: who and where, never the title or the text. */
async function askOwner(
  tx: Tx,
  core: Pick<Core, "notices">,
  r: Pick<Request, "id" | "requesterId" | "ownerUserId" | "deviceId">,
) {
  const [names] = await tx
    .select({ person: orgMembers.displayName, device: devices.name })
    .from(devices)
    .innerJoin(
      orgMembers,
      and(eq(orgMembers.organizationId, devices.organizationId), eq(orgMembers.userId, r.requesterId)),
    )
    .where(eq(devices.id, r.deviceId));
  if (!names) return;
  await openHostRequestNotice(tx, core, {
    ownerUserId: r.ownerUserId,
    requestId: r.id,
    deviceId: r.deviceId,
    ...names,
  });
}

export async function recordHostGrant(
  tx: Tx,
  core: Pick<Core, "audit">,
  sessionId: string,
  launch: Launch,
  grant: Grant,
) {
  const [row] = await tx
    .insert(workSessionAdmissions)
    .values({
      ...launch,
      sessionId,
      activatedSessionId: sessionId,
      state: "activated",
      grantId: grant.id,
      grantRevision: grant.revision,
      decidedBy: launch.ownerUserId,
      decidedAt: sql`statement_timestamp()`,
    })
    .returning({ id: workSessionAdmissions.id });
  if (!row) throw new Error("Missing launch authorization");
  await audit(tx, core, { ...launch, id: row.id, sessionId, state: "activated" });
  return row.id;
}

type ReviewRow = {
  id: string;
  requester_id: string;
  device_id: string;
  project_id: string;
  runtime: RuntimeId;
  permission_mode: PermissionMode;
  revision: number;
  expires_at: string;
};
export async function hostRequests(
  tx: Tx,
  perms: PermissionService,
  id?: string,
): Promise<WorkAdmissionReview[]> {
  const { requesterId: userId } = requester(tx);
  const { rows } = await tx.execute<ReviewRow>(
    sql`select * from app.work_host_requests(${id ?? null}::uuid)`,
  );
  if (!rows.length) return [];
  const access = await loadDeviceAccess(tx, userId);
  const devicesQuery = tx
    .select()
    .from(devices)
    .where(
      and(eq(devices.ownerUserId, userId), inArray(devices.id, [...new Set(rows.map((r) => r.device_id))])),
    );
  const owned = await (id ? devicesQuery.for("share") : devicesQuery);
  const visible = new Set<string>();
  for (const device of owned) {
    if (
      (await perms.decide(tx, { kind: "user", userId }, "device.use", deviceFacts(device, userId, access)))
        .allowed
    )
      visible.add(device.id);
  }
  return rows
    .filter((r) => visible.has(r.device_id))
    .map((r) =>
      WorkAdmissionReview.parse({
        requestId: r.id,
        requesterId: r.requester_id,
        deviceId: r.device_id,
        projectId: r.project_id,
        runtime: r.runtime,
        permissionMode: r.permission_mode,
        revision: r.revision,
        expiresAt: new Date(r.expires_at).toISOString(),
      }),
    );
}

type Result = {
  id: string;
  session_id: string;
  requester_id: string;
  device_id: string;
  state: "rejected" | "withdrawn" | "expired";
};
function terminal(row: Result): Receipt {
  return {
    id: row.id,
    sessionId: row.session_id,
    requesterId: row.requester_id,
    deviceId: row.device_id,
    state: row.state,
  };
}
/** The reviewing owner never acquires requester access to protected input.
 * A terminal receipt remains the fence even if the process exits before cleanup. */
async function retireReview(
  tx: Tx,
  core: Pick<Core, "db" | "realtime"> & Partial<Pick<Core, "notices">>,
  svc: Pick<WorkSessionStartDeps["svc"], "proposalStarts">,
  row: Result,
) {
  const { organizationId, userId, afterCommit } = tenantOf(tx);
  await closeHostRequestNotice(tx, core, row.id);
  const retire = async (requesterTx: Tx) => {
    await closeAdmissionReview(requesterTx, row.session_id);
    // ADR-0154: the proposal this request came from ends with it, and its agent hears why.
    await svc.proposalStarts?.end(requesterTx, row.id, { ok: false, code: `host_request_${row.state}` });
  };
  if (row.requester_id === userId) return retire(tx);
  afterCommit(() => core.db.withTenant({ organizationId, userId: row.requester_id }, retire));
}

export async function endAdmission(
  tx: Tx,
  deps: WorkSessionStartDeps,
  id: string,
  revision: number,
  action: "reject" | "withdraw",
) {
  const current =
    action === "reject"
      ? (await hostRequests(tx, deps.perms, id))[0]
      : await admissionStatus(tx, deps.perms, { requestId: id });
  if (!current) throw missing();
  const {
    rows: [row],
  } = await tx.execute<Result>(
    sql`select * from app.end_work_admission(${id}::uuid,${revision}::integer,${action})`,
  );
  if (!row) {
    if (current.revision !== revision) throw conflict("The request changed.", "admission_changed");
    throw missing();
  }
  await audit(tx, deps.core, terminal(row));
  await retireReview(tx, deps.core, deps.svc, row);
  return row.state;
}

/** Share the Work Zone maintenance tick. No draft content, credentials or paths enter the job queue. */
export async function expireAdmissions(
  core: Pick<Core, "db" | "audit" | "realtime"> & Partial<Pick<Core, "notices">>,
  svc: Pick<WorkSessionStartDeps["svc"], "proposalStarts">,
) {
  let cursor: string | null = null;
  for (;;) {
    const due: { rows: { organization_id: string }[] } = await core.db.pool.query<{
      organization_id: string;
    }>("select organization_id from app.due_work_admission_orgs($1::uuid)", [cursor]);
    for (const { organization_id: organizationId } of due.rows) {
      await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
        const { rows } = await tx.execute<Result>(sql`select * from app.expire_work_admissions()`);
        for (const row of rows) {
          await audit(tx, core, terminal(row));
          await retireReview(tx, core, svc, row);
        }
      });
      cursor = organizationId;
    }
    if (due.rows.length < 100) return;
  }
}

type Continuation = { organizationId: string; requesterId: string; requestId: string };
type Transition = {
  id: string;
  session_id: string;
  requester_id: string;
  device_id: string;
  state: Request["state"] | "stale";
  changed: boolean;
};

async function transitionAudit(tx: Tx, core: Pick<Core, "audit">, row: Transition) {
  if (!row.changed || row.state === "stale") return;
  await audit(tx, core, {
    id: row.id,
    sessionId: row.session_id,
    requesterId: row.requester_id,
    deviceId: row.device_id,
    state: row.state,
  });
}

/** The HTTP response carries no routing keys. A stale host receives the same miss as a stranger. */
export async function acceptAdmission(tx: Tx, deps: WorkSessionStartDeps, id: string, revision: number) {
  const { organizationId, requesterId: owner } = requester(tx);
  const {
    rows: [record],
  } = await tx.execute<Transition>(
    sql`select * from app.accept_work_admission(${id}::uuid,${revision}::integer)`,
  );
  if (!record) throw missing();
  const [device] = await tx
    .select()
    .from(devices)
    .where(and(eq(devices.id, record.device_id), eq(devices.ownerUserId, owner)));
  if (!device || !(await ownerCanUse(tx, deps.perms, device))) throw missing();
  if (record.state === "stale") throw conflict("The request changed.", "admission_changed");
  await transitionAudit(tx, deps.core, record);
  if (record.state === "expired")
    await retireReview(tx, deps.core, deps.svc, { ...record, state: "expired" });
  else await closeHostRequestNotice(tx, deps.core, record.id);
  return {
    state: record.state,
    target: { organizationId, requesterId: record.requester_id, requestId: record.id },
  };
}

async function step(
  tx: Tx,
  { core, svc }: Pick<WorkSessionStartDeps, "core" | "svc">,
  id: string,
  action: "claim" | "lock" | "activate" | "fail",
  revision: number,
) {
  const {
    rows: [row],
  } = await tx.execute<Transition>(
    sql`select * from app.promote_work_admission(${id}::uuid,${action},${revision}::integer)`,
  );
  if (row) await transitionAudit(tx, core, row);
  if (row?.state === "failed" || row?.state === "expired") await closeAdmissionReview(tx, row.session_id);
  if (row?.state === "expired")
    await svc.proposalStarts?.end(tx, id, { ok: false, code: "host_request_expired" });
  return row?.state;
}

// Keep explicit choices distinct from defaults so that both operation replay and a
// change to the effective scope can be checked without duplicating a long prompt.
function bindContext(
  core: WorkSessionStartDeps["core"],
  launch: Launch,
  visibility: SessionAudienceInput,
  clientKind: string | null,
) {
  return createHmac("sha256", core.env.OCW_ENCRYPTION_KEY)
    .update("ocw.work-admission.context.v1\0")
    .update(canonicalJson({ launch, visibility, clientKind }))
    .digest("hex");
}
const Context = z.strictObject({
  visibility: SessionAudienceInput,
  clientKind: ClientKind.nullable(),
  binding: z.string().regex(/^[a-f0-9]{64}$/),
});

function decodeIntent(tx: Tx, core: WorkSessionStartDeps["core"], r: Request) {
  if (!r.intent || r.version !== 1 || r.grantId !== null || r.decidedBy !== r.ownerUserId) return null;
  const { _admission: stored, ...input } = r.intent;
  if (Object.hasOwn(input, "origin")) {
    if (stored === undefined || input.prompt !== true || !r.firstPromptId || !r.clientKind) return null;
    delete input.prompt;
  }
  const launch: Launch = {
    organizationId: r.organizationId,
    requesterId: r.requesterId,
    deviceId: r.deviceId,
    ownerUserId: r.ownerUserId,
    keyGeneration: r.keyGeneration,
    projectId: r.projectId,
    runtime: r.runtime,
    permissionMode: r.permissionMode,
    operationId: r.operationId,
    fingerprint: r.fingerprint,
    firstPromptId: r.firstPromptId,
  };
  const matches = (value: Record<string, unknown>) => {
    const parsed = CreateWorkSessionRequest.safeParse(value);
    if (!parsed.success || parsed.data.scratch || canonicalJson(value) !== canonicalJson(parsed.data))
      return null;
    const original = parsed.data;
    if (!safeEqual(fingerprint(tx, core, original, r.operationId), r.fingerprint)) return null;
    return original;
  };
  let original = matches(input);
  let visibility: SessionAudienceInput;
  let clientKind: string | null = null;
  if (stored !== undefined) {
    const context = Context.safeParse(stored);
    if (!context.success) return null;
    ({ visibility, clientKind } = context.data);
    // Earlier authenticated contexts predate the origin columns. Their existing
    // binding covers no typing device and must never be upgraded to name one.
    if (r.originSource === "unknown" && (r.originDeviceId !== null || r.clientKind !== null)) return null;
    if (
      r.originSource !== "unknown" &&
      (r.clientKind !== clientKind ||
        (r.originSource === "verified_device") !== (r.originDeviceId !== null) ||
        (r.originDeviceId !== null && clientKind !== "desktop"))
    )
      return null;
    const bound =
      r.originSource === "unknown"
        ? { ...launch, operationId: original?.operationId ?? r.operationId }
        : {
            ...launch,
            ...(original?.origin
              ? {
                  sessionId: r.sessionId,
                  createdAt: r.createdAt,
                  expiresAt: new Date(r.expiresAt).toISOString(),
                }
              : {}),
            clientKind: r.clientKind,
            originSource: r.originSource,
            originDeviceId: r.originDeviceId,
          };
    if (!safeEqual(bindContext(core, bound, visibility, clientKind), context.data.binding)) return null;
  } else {
    if (r.originDeviceId !== null) return null;
    // The first writer filled three omitted fields. Recover an older request
    // only when its original, authenticated fingerprint proves the exact input.
    const saved = SessionAudienceInput.safeParse(input.visibility);
    if (!saved.success || input.deviceId !== r.deviceId || input.permissionMode !== r.permissionMode)
      return null;
    visibility = saved.data;
    for (let mask = 1; !original && mask <= 7; mask++) {
      const candidate = { ...input };
      if (mask & 1) delete candidate.deviceId;
      if (mask & 2) delete candidate.permissionMode;
      if (mask & 4) delete candidate.visibility;
      original = matches(candidate);
    }
  }
  if (original?.origin) {
    if (original.operationId !== r.operationId || !clientKind || !r.firstPromptId) return null;
    return { clientKind, original, input: original, visibility };
  }
  if (
    !original ||
    original.projectId !== r.projectId ||
    original.runtime !== r.runtime ||
    (original.operationId && original.operationId.toLowerCase() !== r.operationId) ||
    (original.deviceId && original.deviceId !== r.deviceId) ||
    (original.permissionMode && original.permissionMode !== r.permissionMode) ||
    (original.visibility && canonicalJson(original.visibility) !== canonicalJson(visibility)) ||
    Boolean(original.prompt) !== Boolean(r.firstPromptId)
  )
    return null;
  return {
    clientKind,
    original,
    visibility,
    input: {
      ...original,
      deviceId: r.deviceId,
      permissionMode: r.permissionMode,
      visibility,
      ...(!original.permissionMode ? { rememberMode: false } : {}),
    },
  };
}

const issuer = Symbol("locked admission");
export type Promotion = Scope &
  Pick<Request, "sessionId" | "firstPromptId" | "createdAt" | "operationId"> & {
    [issuer]: Tx;
    admissionId: string;
    expiresAt: string;
    visibility: SessionAudienceInput;
    original: CreateWorkSessionRequest;
  };
export function matchesPromotion(tx: Tx, promotion: Promotion, scope: Scope) {
  return (
    promotion[issuer] === tx &&
    promotion.deviceId === scope.deviceId &&
    promotion.projectId === scope.projectId &&
    promotion.keyGeneration === scope.keyGeneration &&
    promotion.ownerUserId === scope.ownerUserId &&
    promotion.runtime === scope.runtime &&
    promotion.permissionMode === scope.permissionMode
  );
}

/** Neither the reviewer nor a caller-provided identity can read the intent. The
 * durable claim is resumable after a crash. Conditional activation, launch and
 * after-commit publication then share one requester transaction. */
export async function promoteAdmission(
  db: Core["db"],
  deps: WorkSessionStartDeps,
  target: Continuation,
  start: (
    tx: Tx,
    actor: WorkSessionActor,
    input: CreateWorkSessionRequest,
    promotion: Promotion,
    /** ADR-0154: whose proposal it was, so the session and its first prompt keep saying so. */
    proposal: ProposalStartOptions | null,
  ) => Promise<WorkSessionStartResult>,
) {
  const starts = deps.svc.proposalStarts;
  const { organizationId, requesterId: userId, requestId: id } = target;
  const context = { organizationId, userId };
  await db.withTenant(context, (tx) => step(tx, deps, id, "claim", 2));
  await db.withTenant(context, async (tx) => {
    // Use the same order as a retry on another replica. Never hold the
    // project or host while waiting for the operation key.
    const [receipt] = await tx
      .select({ operationId: workSessionAdmissions.operationId })
      .from(workSessionAdmissions)
      .where(
        and(
          eq(workSessionAdmissions.id, id),
          eq(workSessionAdmissions.organizationId, organizationId),
          eq(workSessionAdmissions.requesterId, userId),
        ),
      );
    if (!receipt) return;
    await lockPromptOperation(tx, receipt.operationId);
    if ((await step(tx, deps, id, "lock", 3)) !== "promoting") return;
    const [r] = await tx
      .select()
      .from(workSessionAdmissions)
      .where(
        and(
          eq(workSessionAdmissions.id, id),
          eq(workSessionAdmissions.organizationId, organizationId),
          eq(workSessionAdmissions.requesterId, userId),
        ),
      );
    if (!r) throw missing();
    // The one-use decision on an existing session cannot create or queue anything
    // from a draft. Activate under its original identity before asking for a restart.
    const reattach = z
      .strictObject({
        _reattach: z.literal(true),
        missingOn: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .optional(),
      })
      .safeParse(r.intent);
    if (reattach.success && !r.firstPromptId) {
      const active = await withSavepoint(
        tx,
        async (sp) => {
          const s = await deps.svc.lock(sp, r.sessionId);
          if (
            !s ||
            s.status === "archived" ||
            s.folderPreparationId ||
            s.startedByAgentId ||
            s.checkoutConflict ||
            s.createdBy !== userId ||
            s.projectId !== r.projectId ||
            s.deviceId !== r.deviceId ||
            s.runtime !== r.runtime ||
            s.permissionMode !== r.permissionMode
          )
            return false;
          if ((await step(sp, deps, id, "activate", r.revision)) !== "activated") return false;
          if ((await sessionAdmission(sp, deps.perms, s, userId, s.permissionMode, true)) !== "allowed")
            return false;
          await deps.svc.resumeAdmitted(sp, s, reattach.data.missingOn);
          return true;
        },
        (ok) => ok,
      );
      if (!active) await step(tx, deps, id, "fail", r.revision);
      return;
    }
    const intent = decodeIntent(tx, deps.core, r);
    // Before the session's own writes: the card's streams are locked in the order a decision takes them.
    const proposal = (await starts?.begin(tx, id)) ?? null;
    let refusal = "start_failed";
    const activated =
      intent &&
      (await withSavepoint(
        tx,
        async (sp) => {
          // Lock the project and current participants before resolving the requester.
          const [project] = await sp
            .select({ id: projects.id })
            .from(projects)
            .where(
              and(
                eq(projects.id, r.projectId),
                eq(projects.deviceId, r.deviceId),
                isNull(projects.removedAt),
              ),
            )
            .for("update");
          if (!project) return false;
          const host = await verifiedHost(sp, r);
          if (!host || !(await ownerCanUse(sp, deps.perms, host))) return false;
          const [member] = await sp
            .select({ id: orgMembers.userId })
            .from(orgMembers)
            .where(
              and(
                eq(orgMembers.userId, userId),
                eq(orgMembers.organizationId, organizationId),
                isNull(orgMembers.deactivatedAt),
              ),
            )
            .for("share");
          if (!member) return false;
          const actor = {
            organizationId,
            userId,
            clientKind: intent.clientKind,
            verifiedOriginDeviceId: r.originDeviceId,
          };
          const permit: Promotion = {
            [issuer]: sp,
            admissionId: r.id,
            expiresAt: new Date(r.expiresAt).toISOString(),
            visibility: intent.visibility,
            sessionId: r.sessionId,
            createdAt: r.createdAt,
            firstPromptId: r.firstPromptId,
            operationId: r.operationId,
            original: intent.original,
            deviceId: r.deviceId,
            ownerUserId: r.ownerUserId,
            keyGeneration: r.keyGeneration,
            projectId: r.projectId,
            runtime: r.runtime,
            permissionMode: r.permissionMode,
          };
          const outcome = await start(sp, actor, intent.input, permit, proposal);
          if (!outcome.ok) refusal = outcome.code;
          if (!outcome.ok || outcome.session.id !== r.sessionId) return false;
          if ((await step(sp, deps, id, "activate", r.revision)) !== "activated") return false;
          await starts?.end(sp, id, { ok: true, workSessionId: outcome.session.id });
          return true;
        },
        (ok) => ok,
      ).catch((error: unknown) => {
        // Only a definitive reviewed refusal is terminal. An interrupted
        // transaction remains resumable from its already committed claim.
        if (
          (intent.original.origin || proposal) &&
          error instanceof HttpError &&
          [400, 403, 404, 409, 410].includes(error.statusCode)
        ) {
          refusal = error.code;
          return false;
        }
        throw error;
      }));
    if (!activated) {
      if ((await step(tx, deps, id, "fail", r.revision)) === "failed")
        await starts?.end(tx, id, { ok: false, code: refusal });
    }
  });
}
