import { isDeepStrictEqual } from "node:util";
import {
  CheckoutAdmission,
  CheckoutProjection,
  DiffBranch,
  WORK_SESSION_GRAINS as G,
  Id,
  SessionArtifactPublishRequest,
  type SessionFileSelection,
} from "@ocw/contracts";
import { devices, orgMembers, projects, type TenantCtx, type Tx, tenantOf, workSessions } from "@ocw/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import type { DeviceHub } from "../device";
import { decidePermission, loadPrincipalFactsMany, loadRules, type PermissionService } from "../organization";
import { sessionAdmission } from "./admission";
import { sessionFactsForUsers } from "./facts";
import { decideWorkSessionFileAccess } from "./file-authority";
import { lockFollowAccess } from "./follow";
import { resolveHostFileSelection } from "./host-files";

// Publication and settlement need the full service context even when a file lookup only reads metadata.
type Deps = { core: Core; perms: PermissionService; hub: DeviceHub };
type Target = NonNullable<Awaited<ReturnType<Deps["hub"]["sessionFileTarget"]>>>;

// A session's admitted base and the last observed HEAD have separate meanings.
// Never substitute the default branch, a Git remote or a client-supplied commit.
const Observation = z
  .object({
    lastObservation: z
      .object({
        changes: z.object({
          branch: DiffBranch,
          headSha: CheckoutProjection.shape.baseSha.unwrap().nullable(),
        }),
      })
      .optional(),
  })
  .nullable();

async function current(
  tx: Tx,
  deps: Deps,
  sessionId: string,
  request: {
    recipientIds: string[];
    selection: { checkoutGeneration: string };
  },
  lease?: Target,
) {
  const { userId, organizationId } = tenantOf(tx);
  if (!userId) return null;
  const access = await decideWorkSessionFileAccess(tx, { kind: "user", userId }, G.FILES_VIEW, sessionId, {
    kind: "checkout",
    perms: deps.perms,
  });
  if (!access?.canPrompt) return null;
  const [session] = await tx
    .select({
      id: workSessions.id,
      createdBy: workSessions.createdBy,
      deviceId: workSessions.deviceId,
      branch: workSessions.branch,
      worktree: workSessions.worktree,
      checkout: workSessions.checkoutAdmission,
      diffStat: workSessions.diffStat,
      localId: projects.localId,
    })
    .from(workSessions)
    .innerJoin(
      projects,
      and(
        eq(projects.id, workSessions.projectId),
        eq(projects.deviceId, workSessions.deviceId),
        eq(projects.organizationId, workSessions.organizationId),
      ),
    )
    .where(
      and(
        eq(workSessions.id, sessionId),
        eq(workSessions.projectId, access.projectId),
        eq(workSessions.deviceId, access.deviceId),
        isNull(workSessions.startedByAgentId),
        eq(workSessions.mcpBound, false),
        isNull(workSessions.folderPreparationId),
        isNull(projects.folderPreparationId),
        eq(projects.kind, "folder"),
        isNull(projects.removedAt),
      ),
    );
  if (!session) return null;
  const checkout = CheckoutAdmission.safeParse(session.checkout);
  const branch = DiffBranch.safeParse(session.branch);
  const observation = Observation.safeParse(session.diffStat);
  if (!checkout.success || !branch.success || !observation.success) return null;
  const changes = observation.data?.lastObservation?.changes;
  if (changes && changes.branch !== branch.data) return null;
  const actors = [...new Set([userId, ...request.recipientIds])];
  const principals = await loadPrincipalFactsMany(tx, actors);
  const resources = await sessionFactsForUsers(tx, session, actors);
  const rules = await loadRules(tx);
  for (const id of actors) {
    const who = principals.get(id);
    const facts = resources.get(id);
    if (!who || who.deactivated || !facts) return null;
    const required =
      id === userId
        ? ([G.VIEW, G.FILES_VIEW, G.FILES_REQUEST, G.FILES_SHARE, G.PROMPT, "attachment.upload"] as const)
        : ([G.VIEW, G.FILES_VIEW] as const);
    if (!required.every((action) => decidePermission(who, facts, rules, action).allowed)) return null;
  }
  if (
    lease &&
    (!lease.sessionArtifacts ||
      lease.organizationId !== organizationId ||
      lease.requesterId !== userId ||
      lease.sessionId !== sessionId ||
      lease.projectId !== access.projectId ||
      lease.deviceId !== access.deviceId)
  )
    return null;
  const target = lease ?? (await deps.hub.sessionFileTarget(tx, deps.perms, access));
  if (!target || target.checkoutGeneration !== request.selection.checkoutGeneration) return null;
  return {
    organizationId,
    actorId: userId,
    sessionId,
    deviceId: access.deviceId,
    projectId: access.projectId,
    checkoutGeneration: target.checkoutGeneration,
    deviceGeneration: target.proof.g,
    connectionId: target.proof.c,
    source: {
      checkout: checkout.data,
      branch: branch.data,
      observedHeadSha: changes?.headSha ?? null,
      worktree: session.worktree,
    },
    // Compare the complete internal observation, including changes with equal file counts.
    witness: {
      owner: session.createdBy,
      localId: session.localId,
      proof: target.proof.h,
      diff: session.diffStat,
    },
  };
}

/** An internal selection for reservation only. No host I/O happens under a transaction.
 * The host compares the relative path, expiry and per-file identity on the original lease.
 * The caller must still authorize the transfer under the current storage and device policy. */
export async function resolveArtifactSelection(
  deps: Deps,
  actor: TenantCtx,
  sessionId: string,
  input: unknown,
  options: { signal?: AbortSignal } = {},
) {
  const parsed = SessionArtifactPublishRequest.safeParse(input);
  if (!parsed.success || !actor.userId || !Id.safeParse(sessionId).success || options.signal?.aborted)
    return null;
  const request = parsed.data;
  const { core } = deps;
  const before = await core.db.withTenant(actor, (tx) => current(tx, deps, sessionId, request));
  if (!before) return null;
  const checked = await resolveHostFileSelection(deps, actor, sessionId, request.selection, options);
  if (!checked || checked.target.proof.h !== before.witness.proof) return null;
  return core.db.withTenant(actor, async (tx) => {
    const after = await current(tx, deps, sessionId, request);
    if (
      !after ||
      !isDeepStrictEqual(before, after) ||
      options.signal?.aborted ||
      Date.parse(checked.selection.expiresAt) <= Date.now()
    )
      return null;
    const { witness, ...binding } = after;
    const result = {
      ...binding,
      operationId: request.operationId,
      recipientIds: request.recipientIds,
      selection: checked.selection,
    };
    observations.set(result, structuredClone({ witness, result }));
    return result;
  });
}

type ObservationBinding = NonNullable<Awaited<ReturnType<typeof current>>>;
export type ArtifactSelection = Omit<ObservationBinding, "witness"> &
  Pick<SessionArtifactPublishRequest, "operationId" | "recipientIds"> & { selection: SessionFileSelection };

// Only an observation returned by this resolver is admissible. Keep its original value and
// private witness out of the public result, persisted request and normal API responses.
const observations = new WeakMap<
  object,
  {
    witness: ObservationBinding["witness"];
    result: ArtifactSelection;
  }
>();

/** Recheck a host-validated observation in the requester's own transaction. This uses the
 * live connection projection only. Never ask the host to search or open a file under lock. */
export async function recheckArtifactSelection(tx: Tx, deps: Deps, selection: ArtifactSelection) {
  const observation = observations.get(selection);
  const { organizationId, userId } = tenantOf(tx);
  if (
    !observation ||
    !isDeepStrictEqual(selection, observation.result) ||
    observation.result.organizationId !== organizationId ||
    observation.result.actorId !== userId
  )
    return null;
  const { sessionId, deviceId, recipientIds, checkoutGeneration } = observation.result;
  const [session] = await tx
    .select({ id: workSessions.id })
    .from(workSessions)
    .where(eq(workSessions.id, sessionId))
    .for("share");
  if (!session) return null;
  const [device] = await tx
    .select({ owner: devices.ownerUserId })
    .from(devices)
    .where(eq(devices.id, deviceId))
    .for("share");
  if (!device) return null;
  const members = [...new Set([userId, device.owner, ...recipientIds])];
  await tx
    .select({ id: orgMembers.userId })
    .from(orgMembers)
    .where(inArray(orgMembers.userId, members))
    .orderBy(orgMembers.userId)
    .for("share");
  // Audience and permission changes take this same lock at commit.
  await lockFollowAccess(tx);
  const live = await current(tx, deps, sessionId, { recipientIds, selection: { checkoutGeneration } });
  if (!live) return null;
  const { operationId: _, selection: file, recipientIds: _recipients, ...source } = observation.result;
  if (
    !isDeepStrictEqual(live, { ...source, witness: observation.witness }) ||
    !isDeepStrictEqual(selection, observation.result) ||
    Date.parse(file.expiresAt) <= Date.now()
  )
    return null;
  return structuredClone(observation.result);
}

/** Reuse the same live decision for one persisted reservation. A target here comes
 * from the signed connection, never the device payload or an HTTP parameter. */
export async function currentArtifactSource(
  tx: Tx,
  deps: Deps,
  selection: ArtifactSelection,
  target: Target,
) {
  const { sessionId, actorId, deviceId, recipientIds, checkoutGeneration } = selection;
  const [session] = await tx
    .select()
    .from(workSessions)
    .where(and(eq(workSessions.id, sessionId), eq(workSessions.deviceId, deviceId)))
    .for("share");
  if (!session || actorId !== tenantOf(tx).userId) return null;
  const members = [...new Set([actorId, session.createdBy, ...recipientIds])];
  await tx
    .select({ id: orgMembers.userId })
    .from(orgMembers)
    .where(inArray(orgMembers.userId, members))
    .orderBy(orgMembers.userId)
    .for("share");
  await lockFollowAccess(tx);
  if ((await sessionAdmission(tx, deps.perms, session, actorId)) !== "allowed") return null;
  const live = await current(
    tx,
    deps,
    sessionId,
    { recipientIds, selection: { checkoutGeneration } },
    target,
  );
  if (!live) return null;
  const { operationId: _, selection: file, recipientIds: _recipients, ...source } = selection;
  const { witness, ...binding } = live;
  if (!isDeepStrictEqual(binding, source) || Date.parse(file.expiresAt) <= Date.now()) return null;
  return witness;
}
