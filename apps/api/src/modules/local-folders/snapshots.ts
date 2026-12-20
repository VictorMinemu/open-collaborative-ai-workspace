import { randomUUID } from "node:crypto";
import {
  canonicalJson,
  compatibilityOf,
  type FolderGeneration,
  FolderPreparation,
  RuntimeInfo,
} from "@ocw/contracts";
import {
  FolderDestination,
  type FolderDestinations,
  type FolderExportSelection,
  FolderExportStart,
  type FolderFreezeProof,
  FolderPreflight,
} from "@ocw/contracts/folder-native";
import {
  devices,
  localFolderLeases as leases,
  orgMembers,
  localFolderReceipts as receipts,
  type Tx,
  tenantOf,
  localFolderTransfers as transfers,
} from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { sha256Hex } from "../../lib/crypto";
import { folderModels } from "../work-session";
import { enqueueFolderCommand } from "./commands";
import type { DirectedFolder } from "./directed";
import {
  decideFolder,
  type FolderRow,
  type FolderServices,
  folderAudit,
  folderChanged,
  lockFolder,
} from "./grants";
import {
  acquireFolderLease,
  authorizeFolderTarget,
  type FolderLease,
  generationKey,
  generationOf,
} from "./leases";
import { finishFolderCommand } from "./release";
import { ensureForget } from "./retention";
import { completedUpload, createDownload } from "./transfers";

export async function destination(
  tx: Tx,
  s: FolderServices,
  root: FolderRow,
  serviceDeviceId: string,
  runtime: FolderExportSelection["runtime"],
  held?: { lease: FolderLease; payerId: string },
) {
  if (
    !s.storage ||
    root.revokedAt ||
    (!held && root.revision !== root.confirmedRevision) ||
    serviceDeviceId === root.deviceId
  )
    return null;
  const [row] = await tx
    .select({
      serviceOwnerName: orgMembers.displayName,
      serviceOwnerId: devices.ownerUserId,
      serviceName: devices.name,
    })
    .from(devices)
    .innerJoin(orgMembers, eq(orgMembers.userId, devices.ownerUserId))
    .where(and(eq(devices.id, serviceDeviceId), isNull(orgMembers.deactivatedAt)));
  if (!row) return null;
  const target = await authorizeFolderTarget(
    tx,
    s,
    {
      folderId: root.id,
      revision: root.revision,
      originDeviceId: root.deviceId,
      serviceOwnerId: row.serviceOwnerId,
      serviceDeviceId,
      runtime,
    },
    held?.lease,
  );
  if (target?.service.accountPoolVersion !== 1) return null;
  const info = z
    .array(RuntimeInfo)
    .catch([])
    .parse(target.service.runtimeInfo)
    .find((x) => x.id === runtime);
  if (!info?.installed || compatibilityOf(s.hub.runtimeManifest, runtime, info.version) !== "supported")
    return null;
  const available = await folderModels(
    tx,
    s.permissions,
    root.ownerUserId,
    serviceDeviceId,
    runtime,
    held?.payerId,
  );
  if (!available || available.version !== info.version || !target.current()) return null;
  const view = FolderDestination.safeParse({
    ...row,
    serviceDeviceId,
    runtime,
    administrators: target.audience.admins.length,
    models: available.models,
  });
  if (!view.success) return null;
  const audienceHash = target.audience.hash,
    payerHash = available.payerHash;
  const targetHash = sha256Hex(
    canonicalJson({
      audienceHash,
      payerHash,
      view: view.data,
      version: available.version,
      alias: root.alias,
    }),
  );
  return { view: view.data, audienceHash, payerHash, targetHash, current: target.current };
}
export async function folderDestinations(
  tx: Tx,
  s: FolderServices,
  folderId: string,
): Promise<FolderDestinations | null> {
  const root = await lockFolder(tx, folderId);
  if (
    !root ||
    root.revokedAt ||
    root.ownerUserId !== tenantOf(tx).userId ||
    !(await decideFolder(tx, s.permissions, {
      action: "transfer",
      deviceId: root.deviceId,
      ownerId: root.ownerUserId,
    }))
  )
    return null;
  const rows = await tx
    .select({ id: devices.id })
    .from(devices)
    .where(
      and(
        eq(devices.hostKind, "service"),
        eq(devices.status, "online"),
        eq(devices.isolatedServer, true),
        isNull(devices.revokedAt),
        eq(devices.modelProxyVersion, 1),
        eq(devices.accountPoolVersion, 1),
      ),
    )
    .orderBy(devices.id)
    .limit(256);
  const destinations: FolderDestinations["destinations"] = [];
  for (const d of rows) {
    const advertised = s.hub.folderConnection(d.id)?.capabilities.service?.runtimes ?? [];
    for (const runtime of new Set(advertised)) {
      const candidate = await destination(tx, s, root, d.id, runtime);
      if (candidate) destinations.push(candidate.view);
    }
  }
  return { destinations };
}
export async function preflightSnapshot(tx: Tx, s: FolderServices, input: FolderExportSelection) {
  const root = await lockFolder(tx, input.folderId);
  if (
    !root ||
    root.ownerUserId !== tenantOf(tx).userId ||
    root.deviceId !== input.originDeviceId ||
    root.revision !== input.revision
  )
    return null;
  const eligible = await destination(tx, s, root, input.serviceDeviceId, input.runtime);
  if (!eligible?.view.models.includes(input.model)) return null;
  const { startId, folderId, revision, originDeviceId, serviceDeviceId, runtime, model, source } = input;
  const { serviceName, serviceOwnerId, serviceOwnerName, administrators } = eligible.view;
  const preflight = FolderPreflight.parse({
    selection: { startId, folderId, revision, originDeviceId, serviceDeviceId, runtime, model, source },
    serviceName,
    serviceOwnerId,
    serviceOwnerName,
    administrators,
    audienceHash: eligible.audienceHash,
    payerHash: eligible.payerHash,
    targetHash: eligible.targetHash,
  });
  return eligible.current() ? preflight : null;
}
export async function validSnapshot(tx: Tx, s: FolderServices, intent: FolderExportStart) {
  const now = await preflightSnapshot(tx, s, intent);
  return (
    !!now &&
    now.serviceOwnerId === intent.serviceOwnerId &&
    now.audienceHash === intent.audienceHash &&
    now.payerHash === intent.payerHash &&
    now.targetHash === intent.targetHash
  );
}
export async function startSnapshot(tx: Tx, s: FolderServices, intent: FolderExportStart) {
  const { organizationId, userId } = tenantOf(tx);
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`folder-start:${organizationId}:${userId}:${intent.startId}`},0))`,
  );
  if (!(await validSnapshot(tx, s, intent))) return { kind: "denied" as const };
  return acquireFolderLease(tx, s, intent);
}
type Proof = z.infer<typeof FolderFreezeProof>;
function intentFor(ctx: DirectedFolder, proof: Proof) {
  const { lease: l, command: c } = ctx;
  if (c.action !== "freeze" || l.phase !== "preparing" || l.stopId || !ctx.current()) return null;
  const parsed = FolderExportStart.safeParse(l.intent);
  if (
    !parsed.success ||
    parsed.data.sha256 !== proof.sha256 ||
    parsed.data.baseline !== proof.baseline ||
    parsed.data.consentHash !== proof.consentHash
  )
    return null;
  return parsed.data;
}
export async function frozenSnapshot(tx: Tx, s: FolderServices, ctx: DirectedFolder, proof: Proof) {
  const intent = intentFor(ctx, proof);
  if (!intent || !(await validSnapshot(tx, s, intent)) || !ctx.current()) return false;
  const { command: c, lease: l } = ctx;
  const [t] = await tx
    .select({ id: transfers.id })
    .from(transfers)
    .where(
      and(
        eq(transfers.operationId, c.operationId),
        eq(transfers.preparationId, l.preparationId),
        eq(transfers.direction, "upload"),
        eq(transfers.purpose, "snapshot"),
      ),
    );
  if (!t) return false;
  if (l.frozenAt) return true;
  await tx.insert(receipts).values({
    ...generationKey(c.generation),
    kind: "frozen",
    operationId: c.operationId,
    digest: proof.baseline,
  });
  await tx
    .update(leases)
    .set({ frozenAt: new Date().toISOString() })
    .where(eq(leases.preparationId, l.preparationId));
  await folderAudit(tx, s, "frozen", l.folderId, l.originDeviceId, true, "device");
  await folderChanged(tx, s, ctx.root);
  return true;
}
/** Set possible remote delivery and stage reservation in the SAME transaction
 * as durable enqueue. A lost Stage ack can never take the unsent exit. */
export async function dispatchSnapshot(tx: Tx, s: FolderServices, ctx: DirectedFolder, proof: Proof) {
  const { lease: l } = ctx;
  const intent = intentFor(ctx, proof);
  if (!intent || !l.frozenAt) return false;
  if (l.dispatchedAt) return !!l.stageId;
  if (!(await validSnapshot(tx, s, intent)) || !ctx.current()) return false;
  const upload = await completedUpload(tx, proof.generation, "snapshot");
  if (
    !upload ||
    upload.sha256 !== intent.sha256 ||
    upload.bytes !== intent.bytes ||
    upload.manifestSha256 !== intent.baseline
  )
    return false;
  const stageId = randomUUID();
  await tx
    .update(leases)
    .set({ dispatchedAt: new Date().toISOString(), stageId })
    .where(eq(leases.preparationId, l.preparationId));
  await createDownload(tx, s, proof.generation, "snapshot", stageId);
  await folderAudit(tx, s, "dispatch", l.folderId, l.serviceDeviceId, true);
  await folderChanged(tx, s, ctx.root);
  return true;
}
export async function cancelNeverDispatched(tx: Tx, s: FolderServices, l: FolderLease, root: FolderRow) {
  if (l.phase === "released") return !l.dispatchedAt && l.stopReason === "never_dispatched";
  if (l.phase !== "preparing" || l.dispatchedAt || l.stageId || l.sessionId || l.stopId) return false;
  const g = FolderPreparation.parse(generationOf(l));
  const releaseId = randomUUID(),
    now = new Date().toISOString();
  await tx.insert(receipts).values({
    ...generationKey(g),
    kind: "discard",
    operationId: releaseId,
    digest: sha256Hex(canonicalJson({ generation: g, reason: "never_dispatched" })),
  });
  await tx
    .update(transfers)
    .set({ supersededAt: now })
    .where(
      and(
        eq(transfers.preparationId, l.preparationId),
        isNull(transfers.completedAt),
        isNull(transfers.supersededAt),
      ),
    );
  await tx
    .update(leases)
    .set({
      phase: "released",
      disposition: "discarded",
      stopReason: "never_dispatched",
      releaseId,
      releasedAt: now,
    })
    .where(eq(leases.preparationId, l.preparationId));
  await enqueueFolderCommand(tx, s.hub, l.originDeviceId, {
    action: "release",
    generation: g,
    operationId: releaseId,
  });
  await folderAudit(tx, s, "cancel_unsent", root.id, root.deviceId, true);
  await folderChanged(tx, s, root);
  return true;
}
export async function cancelSnapshot(tx: Tx, s: FolderServices, ctx: DirectedFolder, proof: Proof) {
  if (ctx.command.action !== "freeze") return false;
  if (!intentFor(ctx, proof) && ctx.lease.phase !== "released") return false;
  return cancelNeverDispatched(tx, s, ctx.lease, ctx.root);
}
export async function confirmOriginRelease(
  tx: Tx,
  s: FolderServices,
  ctx: DirectedFolder,
  g: FolderGeneration,
) {
  const { lease: l, command: c } = ctx;
  if (l.phase !== "released" || c.action !== "release" || c.operationId !== l.releaseId || !ctx.current())
    return false;
  if (l.originReleasedAt) return true;
  await tx.insert(receipts).values({
    ...generationKey(g),
    sessionId: l.sessionId,
    kind: "released",
    operationId: c.operationId,
    digest: sha256Hex(canonicalJson({ generation: g, releaseId: c.operationId })),
  });
  const [released] = await tx
    .update(leases)
    .set({ originReleasedAt: new Date().toISOString() })
    .where(eq(leases.preparationId, l.preparationId))
    .returning();
  if (!released) throw Error("Missing release");
  await ensureForget(tx, s, released);
  await finishFolderCommand(tx, l.originDeviceId, c.operationId);
  await folderAudit(tx, s, "origin_release", l.folderId, l.originDeviceId, true, "device");
  await folderChanged(tx, s, ctx.root);
  return true;
}
