import { randomUUID } from "node:crypto";
import {
  canonicalJson,
  FOLDER_LIMITS,
  FolderGeneration,
  FolderLeaseIntent,
  FolderPreparation,
  RuntimeInfo,
} from "@ocw/contracts";
import {
  devices,
  localFolderLeases as leases,
  type Tx,
  tenantOf,
  localFolderTransfers as transfers,
} from "@ocw/db";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { sha256Hex } from "../../lib/crypto";
import { deviceFacts, loadDeviceAccess } from "../device";
import { consentRoster, orgResource } from "../organization";
import { canReserveObject } from "./capacity";
import { enqueueFolderCommand } from "./commands";
import {
  decideFolder,
  decideForOwner,
  type FolderServices,
  folderAudit,
  folderChanged,
  lockFolder,
} from "./grants";
import { hasCommittingEdit, hasLiveApply } from "./holds";
import { watchFolderObject } from "./watch-object";

export type FolderLease = typeof leases.$inferSelect;
type Key = Pick<
  FolderLease,
  | "preparationId"
  | "ownerUserId"
  | "organizationId"
  | "generation"
  | "originDeviceId"
  | "serviceDeviceId"
  | "folderId"
>;
export function generationKey(g: FolderGeneration): Key {
  return {
    organizationId: g.organizationId,
    ownerUserId: g.ownerId,
    folderId: g.folderId,
    originDeviceId: g.originDeviceId,
    serviceDeviceId: g.serviceDeviceId,
    preparationId: g.preparationId,
    generation: g.generation,
  };
}
export function generationOf(r: FolderLease): FolderGeneration {
  const {
    organizationId,
    ownerUserId: ownerId,
    folderId,
    originDeviceId,
    serviceDeviceId,
    preparationId,
    generation,
    sessionId,
  } = r;
  return FolderGeneration.parse({
    organizationId,
    ownerId,
    folderId,
    originDeviceId,
    serviceDeviceId,
    preparationId,
    generation,
    ...(sessionId ? { phase: "execution", sessionId } : { phase: "preparation" }),
  });
}
export async function lockLease(tx: Tx, preparationId: string) {
  const [lease] = await tx.select().from(leases).where(eq(leases.preparationId, preparationId)).for("update");
  return lease;
}
/** The service owner and administrators keep their existing visibility rules.
 * Pin every potential reader in consent, including changes to that set. */
export async function folderAudience(tx: Tx, ownerId: string, serviceOwnerId: string) {
  const { present, admins } = await consentRoster(tx, [ownerId, serviceOwnerId]);
  return {
    present,
    admins,
    hash: sha256Hex(
      canonicalJson({ organizationId: tenantOf(tx).organizationId, ownerId, serviceOwnerId, admins }),
    ),
  };
}
export type FolderTarget = Pick<
  FolderLeaseIntent,
  "folderId" | "revision" | "originDeviceId" | "serviceDeviceId" | "serviceOwnerId" | "runtime"
>;
export async function authorizeFolderTarget(tx: Tx, s: FolderServices, i: FolderTarget, held?: FolderLease) {
  const ownerId = held?.ownerUserId ?? tenantOf(tx).userId;
  if (
    held &&
    (held.phase !== "executing" ||
      held.organizationId !== tenantOf(tx).organizationId ||
      held.folderId !== i.folderId ||
      held.originDeviceId !== i.originDeviceId ||
      held.serviceDeviceId !== i.serviceDeviceId ||
      held.runtime !== i.runtime ||
      held.serviceOwnerId !== i.serviceOwnerId ||
      !held.sessionId)
  )
    return null;
  if (!ownerId || i.serviceDeviceId === i.originDeviceId) return null;
  const a = s.hub.folderConnection(i.originDeviceId);
  const b = s.hub.folderConnection(i.serviceDeviceId);
  if (
    (!held && (!a?.capabilities.source || !a.confirmed(i.folderId, i.revision))) ||
    !b?.proxy ||
    !b.capabilities.service?.runtimes.includes(i.runtime)
  )
    return null;
  const decide = held ? decideForOwner : decideFolder;
  if (!(await decide(tx, s.permissions, { action: "transfer", deviceId: i.originDeviceId, ownerId })))
    return null;
  const [d] = await tx.select().from(devices).where(eq(devices.id, i.serviceDeviceId));
  if (
    !d ||
    d.revokedAt ||
    d.status !== "online" ||
    d.hostKind !== "service" ||
    !d.isolatedServer ||
    d.ownerUserId !== i.serviceOwnerId ||
    d.modelProxyVersion !== 1 ||
    !z
      .array(RuntimeInfo)
      .catch([])
      .parse(d.runtimeInfo)
      .some((r) => r.id === i.runtime && r.installed)
  )
    return null;
  const who = { kind: "user" as const, userId: ownerId };
  const access = await loadDeviceAccess(tx, ownerId);
  if (
    !(await s.permissions.decide(tx, who, "device.use", deviceFacts(d, ownerId, access))).allowed ||
    !(await s.permissions.decide(tx, who, "work_session.create", orgResource())).allowed ||
    !(await s.permissions.decide(tx, { kind: "device", deviceId: d.id }, "device.link")).allowed
  )
    return null;
  const audience = await folderAudience(tx, ownerId, d.ownerUserId);
  if (!audience.present || (!held && !a?.current()) || !b.current()) return null;
  return {
    service: d,
    audience,
    current: () => b.current() && (!!held || !!(a?.current() && a.confirmed(i.folderId, i.revision))),
  };
}
type LeaseAnswer =
  | { kind: "denied" | "busy" }
  | { kind: "acquired" | "replay"; generation: FolderGeneration };
const denied = { kind: "denied" } as const;
const busy = { kind: "busy" } as const;
/** Internal admission only. The public start boundary additionally requires
 * native proof, an eligible payer and a compatible runtime and model. */
export async function acquireFolderLease(
  tx: Tx,
  s: FolderServices,
  request: FolderLeaseIntent,
): Promise<LeaseAnswer> {
  const { organizationId, userId: ownerId } = tenantOf(tx);
  const parsed = FolderLeaseIntent.safeParse(request);
  if (!parsed.success || !ownerId) return denied;
  const i = parsed.data;
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`folder-start:${organizationId}:${ownerId}:${i.startId}`},0))`,
  );
  const root = await lockFolder(tx, i.folderId);
  if (
    !root ||
    root.ownerUserId !== ownerId ||
    root.revokedAt ||
    root.deviceId !== i.originDeviceId ||
    root.revision !== i.revision ||
    root.confirmedRevision !== i.revision
  )
    return denied;
  const target = await authorizeFolderTarget(tx, s, i);
  if (!target || target.audience.hash !== i.audienceHash) {
    await folderAudit(tx, s, "prepare", root.id, root.deviceId, false);
    return denied;
  }
  const [previous] = await tx
    .select()
    .from(leases)
    .where(and(eq(leases.ownerUserId, ownerId), eq(leases.startId, i.startId)));
  if (previous)
    return canonicalJson(previous.intent) === canonicalJson(i)
      ? { kind: "replay", generation: generationOf(previous) }
      : denied;
  const [latest] = await tx
    .select()
    .from(leases)
    .where(eq(leases.folderId, root.id))
    .orderBy(desc(leases.generation))
    .limit(1);
  // Wait for the origin's release even when the service has already stopped.
  if (latest && (!latest.releasedAt || !latest.originReleasedAt)) return busy;
  if ((await hasCommittingEdit(tx, root.id)) || (await hasLiveApply(tx, root.id))) return busy;
  if (!target.current()) return denied;
  if (!(await canReserveObject(tx, ownerId, i.bytes, "acquire"))) return busy;
  const generation = FolderPreparation.parse({
    phase: "preparation",
    organizationId,
    ownerId,
    folderId: i.folderId,
    originDeviceId: i.originDeviceId,
    serviceDeviceId: i.serviceDeviceId,
    generation: (latest?.generation ?? 0) + 1,
    preparationId: randomUUID(),
  });
  const key = generationKey(generation);
  await tx.insert(leases).values({
    ...key,
    startId: i.startId,
    revision: i.revision,
    serviceOwnerId: i.serviceOwnerId,
    runtime: i.runtime,
    model: i.model,
    baseline: i.baseline,
    audienceHash: i.audienceHash,
    intent: i,
  });
  const operationId = randomUUID();
  const objectId = randomUUID();
  await watchFolderObject(tx, s, generation.preparationId, objectId);
  await tx.insert(transfers).values({
    ...key,
    revision: i.revision,
    operationId,
    objectId,
    purpose: "snapshot",
    direction: "upload",
    bytes: i.bytes,
    sha256: i.sha256,
    manifestSha256: i.baseline,
    expiresAt: new Date(Date.now() + FOLDER_LIMITS.claimMs).toISOString(),
  });
  await enqueueFolderCommand(tx, s.hub, i.originDeviceId, { action: "freeze", operationId, generation });
  await s.core.jobs.sendInTx(
    tx,
    "local_folder.supervise",
    { organizationId, ownerId, preparationId: generation.preparationId },
    { startAfter: new Date(Date.now() + FOLDER_LIMITS.executionMs) },
  );
  await folderAudit(tx, s, "prepare", root.id, root.deviceId, true);
  await folderChanged(tx, s, root);
  return { kind: "acquired", generation };
}
