import { randomUUID } from "node:crypto";
import {
  canonicalJson,
  EventTypes,
  type FolderExecutionPermit,
  type FolderGrant,
  type FolderReduction,
  type FolderRight,
  type FolderSyncRequest,
  type FolderSyncState,
  type FolderView,
  narrowerFolderGrants,
} from "@ocw/contracts";
import { FolderDesktopIdentity, FolderDisplayName } from "@ocw/contracts/folder-native";
import {
  agents,
  devices,
  localFolderGrants,
  localFolderOperations,
  localFolders,
  orgMembers,
  orgUnits,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { ApprovalService } from "../approval";
import type { ObjectStorage } from "../artifact";
import type { DeviceHub, DeviceRef } from "../device";
import { agentResource, deviceResource, localFolderResource, type PermissionService } from "../organization";
import { pendingFolderApprovals } from "../tool-approval";
import type { WorkSessionModule } from "../work-session";

export interface FolderServices {
  closeBound?: (tx: Tx, row: import("./execution").BoundSession, reason: string) => Promise<void>;
  finishSession?: WorkSessionModule["finishFolder"];
  rejectedStage?: (
    device: DeviceRef,
    row: typeof import("@ocw/db").deviceCommands.$inferSelect,
  ) => Promise<void>;
  serviceOffline?: (tx: Tx, device: DeviceRef, reason?: "offline" | "capability") => Promise<void>;
  execution?: (tx: Tx, row: import("./execution").BoundSession) => Promise<FolderExecutionPermit | null>;
  commandPermit?: WorkSessionModule["commandPermit"];
  startSession?: WorkSessionModule["start"];
  storage?: ObjectStorage | null;
  core: Core;
  hub: DeviceHub;
  permissions: PermissionService;
  approvals: ApprovalService;
}
export type FolderRow = typeof localFolders.$inferSelect;
type Action = { ownerId: string; deviceId: string } & (
  | { action: "manage" | "transfer" }
  | { action: "use"; agentId: string; folderId: string; revision: number; right: FolderRight }
);
const user = (userId: string) => ({ kind: "user" as const, userId });
const acting = (agentId: string, ownerId: string) => ({
  kind: "agent" as const,
  agentId,
  onBehalfOfUserId: ownerId,
});
const tools = { tool: "ocw_local_folder" };

async function botCandidates(tx: Tx, only?: string) {
  return tx
    .select({
      agentId: agents.id,
      name: agents.name,
      ownerUserId: agents.ownerUserId,
      scope: agents.scope,
      unitId: agents.unitId,
      path: orgUnits.path,
    })
    .from(agents)
    .leftJoin(orgUnits, eq(orgUnits.id, agents.unitId))
    .where(and(isNull(agents.deletedAt), eq(agents.status, "ready"), only ? eq(agents.id, only) : undefined))
    .orderBy(asc(agents.id));
}
type Candidate = Awaited<ReturnType<typeof botCandidates>>[number];
async function eligibleBot(tx: Tx, permissions: PermissionService, owner: string, bot: Candidate) {
  if (bot.unitId && !bot.path) return false;
  const facts = { scope: bot.scope, ownerUserId: bot.ownerUserId, disabled: false, unitPath: bot.path ?? [] };
  const person = { ...agentResource(facts, owner), ...tools };
  if (!(await permissions.decide(tx, user(owner), "bot.read", person)).allowed) return false;
  const self = { ...agentResource(facts, null), ...tools };
  return (await permissions.decide(tx, acting(bot.agentId, owner), "bot.tool.use", self, person)).allowed;
}

/** All use decisions intersect the live source owner, resolver and exact
 * grant. The Agent Channel separately rechecks the turn's readable audience. */
export async function decideFolder(tx: Tx, permissions: PermissionService, a: Action): Promise<boolean> {
  if (tenantOf(tx).userId !== a.ownerId) return false;
  return decideForOwner(tx, permissions, a);
}
/** Private to this module. Only an independently authenticated session may
 * supply a persisted owner in a system transaction. */
export async function decideForOwner(tx: Tx, permissions: PermissionService, a: Action) {
  const [d] = await tx
    .select({ owner: devices.ownerUserId, host: devices.hostKind, revokedAt: devices.revokedAt })
    .from(devices)
    .where(eq(devices.id, a.deviceId));
  if (d?.host !== "desktop" || d.owner !== a.ownerId || d.revokedAt) return false;
  const source = localFolderResource({ owner: true, granted: false, revoked: false });
  const who = user(a.ownerId);
  if (a.action === "manage")
    return (await permissions.decide(tx, who, "local_folder.manage", source)).allowed;
  if (!(await permissions.decide(tx, { kind: "device", deviceId: a.deviceId }, "device.link")).allowed)
    return false;
  if (a.action === "transfer") {
    const device = deviceResource({ ownerUserId: d.owner, shared: false, revoked: false }, a.ownerId);
    return (
      (await permissions.decide(tx, who, "local_folder.transfer", source)).allowed &&
      (await permissions.decide(tx, who, "work_session.create", device)).allowed &&
      (await permissions.decide(tx, who, "device.use", device)).allowed
    );
  }
  if (a.action !== "use") return false;
  const [g] = await tx
    .select({ rights: localFolderGrants.rights })
    .from(localFolderGrants)
    .innerJoin(localFolders, eq(localFolderGrants.folderId, localFolders.id))
    .where(
      and(
        eq(localFolders.id, a.folderId),
        eq(localFolders.deviceId, a.deviceId),
        eq(localFolders.ownerUserId, a.ownerId),
        eq(localFolders.revision, a.revision),
        eq(localFolders.confirmedRevision, a.revision),
        isNull(localFolders.revokedAt),
        eq(localFolderGrants.agentId, a.agentId),
      ),
    );
  if (!g?.rights.includes(a.right)) return false;
  const [bot] = await botCandidates(tx, a.agentId);
  if (!bot || !(await eligibleBot(tx, permissions, a.ownerId, bot))) return false;
  const resource = localFolderResource({
    owner: false,
    granted: true,
    revoked: false,
    unitPath: bot.path ?? [],
  });
  return (await permissions.decide(tx, acting(a.agentId, a.ownerId), "local_folder.use", resource, resource))
    .allowed;
}

export async function desktopIdentity(
  tx: Tx,
  s: FolderServices,
  deviceId: string,
): Promise<FolderDesktopIdentity | null> {
  const ownerId = tenantOf(tx).userId;
  if (!ownerId || !(await decideFolder(tx, s.permissions, { action: "manage", ownerId, deviceId })))
    return null;
  const [person] = await tx
    .select({ ownerName: orgMembers.displayName, deviceName: devices.name })
    .from(devices)
    .innerJoin(orgMembers, eq(orgMembers.userId, devices.ownerUserId))
    .where(eq(devices.id, deviceId));
  if (!person) return null;
  const bots: FolderDesktopIdentity["agents"] = [];
  for (const bot of await botCandidates(tx)) {
    if (bots.length >= 512) break;
    if (FolderDisplayName.safeParse(bot.name).success && (await eligibleBot(tx, s.permissions, ownerId, bot)))
      bots.push({ agentId: bot.agentId, name: bot.name });
  }
  const parsed = FolderDesktopIdentity.safeParse({
    organizationId: tenantOf(tx).organizationId,
    deviceId,
    ownerId,
    ...person,
    agents: bots,
  });
  return parsed.success ? parsed.data : null;
}
export async function folderGrants(tx: Tx, folderId: string): Promise<FolderGrant[]> {
  return tx
    .select({
      agentId: localFolderGrants.agentId,
      requesterId: localFolderGrants.ownerUserId,
      rights: localFolderGrants.rights,
    })
    .from(localFolderGrants)
    .where(eq(localFolderGrants.folderId, folderId))
    .orderBy(asc(localFolderGrants.agentId));
}
export async function syncState(tx: Tx, row: FolderRow): Promise<FolderSyncState> {
  return {
    folderId: row.id,
    alias: row.alias,
    revision: row.revision,
    nonce: row.nonce,
    grants: await folderGrants(tx, row.id),
    revokedAt: row.revokedAt ? new Date(row.revokedAt).toISOString() : null,
  };
}
export async function viewFolder(tx: Tx, s: FolderServices, row: FolderRow): Promise<FolderView> {
  const current = s.hub.folderConnection(row.deviceId);
  const live = current?.capabilities.source;
  return {
    folderId: row.id,
    alias: row.alias,
    deviceId: row.deviceId,
    revision: row.revision,
    grants: await folderGrants(tx, row.id),
    pendingSync:
      row.confirmedRevision !== row.revision || (!!current && !current.confirmed(row.id, row.revision)),
    online: !!live,
    writeSupported: live?.write === true,
  };
}
/** A result belongs to the owner and the original registration. Bot grant
 * revisions never rewrite its frozen evidence. Require the latest source
 * consent on this connection and never revive a revoked registration. */
export function currentReviewConsent(s: FolderServices, root: FolderRow, frozenRevision: number) {
  const link = s.hub.folderConnection(root.deviceId);
  return (
    !root.revokedAt &&
    root.revision >= frozenRevision &&
    root.revision === root.confirmedRevision &&
    !!link?.capabilities.source &&
    link.confirmed(root.id, root.revision) &&
    link.current()
  );
}
export async function folderAudit(
  tx: Tx,
  s: FolderServices,
  op: string,
  folderId: string | null,
  deviceId: string | null,
  allowed: boolean,
  actor: "user" | "device" = "user",
  agentId?: string,
) {
  await s.core.audit.record(tx, {
    action: `local_folder.${op}`,
    actorKind: actor,
    actorId: actor === "device" ? deviceId : (tenantOf(tx).userId ?? null),
    userId: tenantOf(tx).userId ?? null,
    deviceId,
    agentId: agentId ?? null,
    resourceType: "local_folder",
    resourceId: folderId,
    result: allowed ? "success" : "denied",
  });
}
export async function folderChanged(tx: Tx, s: FolderServices, row: FolderRow) {
  await s.core.realtime.appendEvent(tx, `user:${row.ownerUserId}`, EventTypes.localFolderUpdated, {
    folderId: row.id,
    revision: row.revision,
  });
}

/** The locked revision is the ordered decision point for consent and commit.
 * A permit already committed keeps its receipt but cannot disclose stale data. */
async function replaceGrants(tx: Tx, s: FolderServices, row: FolderRow, grants: FolderGrant[]) {
  await tx.delete(localFolderGrants).where(eq(localFolderGrants.folderId, row.id));
  if (grants.length)
    await tx.insert(localFolderGrants).values(
      grants.map((g) => ({
        organizationId: row.organizationId,
        ownerUserId: row.ownerUserId,
        originDeviceId: row.deviceId,
        folderId: row.id,
        agentId: g.agentId,
        rights: g.rights,
      })),
    );
  await tx
    .update(localFolderOperations)
    .set({ state: "cancelled", body: null, result: null, completedAt: sql`now()` })
    .where(
      and(
        eq(localFolderOperations.folderId, row.id),
        inArray(localFolderOperations.state, ["queued", "claimed"]),
      ),
    );
  const ids = await pendingFolderApprovals(tx, row.id);
  if (ids.length) await s.approvals.closeGone(tx, { ids });
  await folderChanged(tx, s, row);
}
export async function lockFolder(tx: Tx, folderId: string) {
  const [row] = await tx.select().from(localFolders).where(eq(localFolders.id, folderId)).for("update");
  return row;
}
export type GrantAnswer = { status: 200; row: FolderRow } | { status: 404 | 409 };
export async function syncConsent(
  tx: Tx,
  s: FolderServices,
  device: DeviceRef,
  body: FolderSyncRequest,
): Promise<GrantAnswer> {
  const { deviceId, ownerUserId: ownerId, organizationId } = device;
  const link = s.hub.folderConnection(deviceId);
  if (
    !link?.capabilities.source ||
    !(await decideFolder(tx, s.permissions, { action: "manage", ownerId, deviceId }))
  )
    return { status: 404 };
  // Order first registration races even before a folder row exists.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${deviceId},736))`);
  const current = await lockFolder(tx, body.folderId);
  if (current && (current.deviceId !== deviceId || current.ownerUserId !== ownerId)) return { status: 404 };
  if (current?.revokedAt) return { status: 409 };
  if (current && current.alias !== body.alias) return { status: 409 };
  const old = current ? await folderGrants(tx, current.id) : [];
  const { nonce, revision } = body;
  const grants = [...body.grants].sort((a, b) => a.agentId.localeCompare(b.agentId));
  if (
    current &&
    current.revision === revision &&
    current.nonce === nonce &&
    !body.revoke &&
    canonicalJson(old) === canonicalJson(grants)
  ) {
    if (!link.current()) return { status: 404 };
    if (current.confirmedRevision !== revision) {
      await tx
        .update(localFolders)
        .set({ confirmedRevision: revision })
        .where(eq(localFolders.id, current.id));
      await folderChanged(tx, s, current);
    }
    tenantOf(tx).afterCommit(() => link.confirm(body.folderId, revision));
    return { status: 200, row: { ...current, confirmedRevision: revision } };
  }
  if (
    revision !== (current?.revision ?? 0) + 1 ||
    current?.nonce !== body.previousNonce ||
    nonce === current?.nonce ||
    (body.revoke && (!current || grants.length))
  )
    return { status: 409 };
  if (!current) {
    const [{ n } = { n: 128 }] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(localFolders)
      .where(eq(localFolders.deviceId, deviceId));
    if (n >= 128) return { status: 409 };
  }
  if (!narrowerFolderGrants(old, grants)) {
    for (const grant of grants) {
      if (
        grant.requesterId !== ownerId ||
        (grant.rights.includes("write") && !link.capabilities.source.write)
      )
        return { status: 404 };
      const [bot] = await botCandidates(tx, grant.agentId);
      if (!bot || !(await eligibleBot(tx, s.permissions, ownerId, bot))) return { status: 404 };
      const r = localFolderResource({
        owner: false,
        granted: true,
        revoked: false,
        unitPath: bot.path ?? [],
      });
      if (!(await s.permissions.decide(tx, acting(bot.agentId, ownerId), "local_folder.use", r, r)).allowed)
        return { status: 404 };
    }
  }
  if (!link.current()) return { status: 404 };
  const next = {
    revision,
    nonce,
    confirmedRevision: revision,
    updatedAt: sql`now()`,
    revokedAt: body.revoke ? sql`now()` : null,
  };
  const [row] = current
    ? await tx.update(localFolders).set(next).where(eq(localFolders.id, current.id)).returning()
    : await tx
        .insert(localFolders)
        .values({
          ...next,
          id: body.folderId,
          organizationId,
          deviceId,
          ownerUserId: ownerId,
          alias: body.alias,
        })
        .onConflictDoNothing()
        .returning();
  if (!row) return { status: 409 };
  await replaceGrants(tx, s, row, grants);
  if (!body.revoke) tenantOf(tx).afterCommit(() => link.confirm(body.folderId, revision));
  return { status: 200, row };
}

export async function narrowConsent(
  tx: Tx,
  s: FolderServices,
  id: string,
  change: FolderReduction | { revision: number },
): Promise<GrantAnswer> {
  const current = await lockFolder(tx, id);
  const ownerId = tenantOf(tx).userId;
  if (
    !current ||
    current.revokedAt ||
    !ownerId ||
    !(await decideFolder(tx, s.permissions, { action: "manage", ownerId, deviceId: current.deviceId }))
  )
    return { status: 404 };
  if (change.revision !== current.revision) return { status: 409 };
  const old = await folderGrants(tx, id);
  const revoke = !("agentId" in change);
  const grants = revoke
    ? []
    : old.flatMap((g) =>
        g.agentId !== change.agentId ? [g] : change.rights ? [{ ...g, rights: change.rights }] : [],
      );
  if (!revoke && (!narrowerFolderGrants(old, grants) || narrowerFolderGrants(grants, old)))
    return { status: 409 };
  const [row] = await tx
    .update(localFolders)
    .set({
      revision: current.revision + 1,
      nonce: randomUUID(),
      updatedAt: sql`now()`,
      revokedAt: revoke ? sql`now()` : null,
    })
    .where(eq(localFolders.id, id))
    .returning();
  if (!row) return { status: 404 };
  await replaceGrants(tx, s, row, grants);
  return { status: 200, row };
}
