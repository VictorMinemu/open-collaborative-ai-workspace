import { randomUUID } from "node:crypto";
import {
  canonicalJson,
  type FolderGeneration,
  FolderLeaseIntent,
  FolderTransfer,
  type FolderTransferRequest,
  type FolderTransferStatus,
  Id,
  FOLDER_LIMITS as L,
} from "@ocw/contracts";
import {
  localFolderLeases as leases,
  localFolderReceipts as receipts,
  localFolderResults as results,
  type Tx,
  localFolderTransfers as transfers,
} from "@ocw/db";
import { and, eq, isNotNull, isNull, ne } from "drizzle-orm";
import { sha256Hex } from "../../lib/crypto";
import { canReserveObject } from "./capacity";
import { enqueueFolderCommand } from "./commands";
import { type DeviceOperation, type DirectedFolder, withFolderCommand } from "./directed";
import { currentReviewConsent, decideFolder, type FolderServices, folderAudit } from "./grants";
import { authorizeFolderTarget, generationKey } from "./leases";
import { watchFolderObject } from "./watch-object";

type Row = typeof transfers.$inferSelect;
export const ATTEMPTS = 5;
export const STREAM_LIMIT = 120000;
const live = (r: Row) => !r.purgedAt && !r.supersededAt;
const expired = (r: Row) => Date.parse(r.expiresAt) <= Date.now();
const bound = (a: Row, b: Row) =>
  a.revision === b.revision &&
  a.bytes === b.bytes &&
  a.sha256 === b.sha256 &&
  a.manifestSha256 === b.manifestSha256 &&
  a.purpose === b.purpose &&
  a.direction === b.direction &&
  (a.direction === "upload" || a.objectId === b.objectId);
export const folderObjectKey = (organizationId: string, objectId: string) =>
  Id.parse(organizationId) + "/private-folders/" + Id.parse(objectId);

function describe(ctx: DirectedFolder, row: Row): FolderTransfer {
  const { direction, purpose, objectId, revision, sha256, manifestSha256, bytes } = row;
  return FolderTransfer.parse({
    claimId: row.id,
    objectId,
    operationId: ctx.command.operationId,
    generation: ctx.command.generation,
    direction,
    purpose,
    revision,
    ...(purpose === "result" && direction === "download" && ctx.root.revision !== revision
      ? { reviewRevision: ctx.root.revision }
      : {}),
    sha256,
    manifestSha256,
    bytes,
    expiresAt: new Date(row.expiresAt).toISOString(),
  });
}
export const transferDigest = (t: FolderTransfer) => sha256Hex(canonicalJson(t));
export const transferDeadline = (t: FolderTransfer) =>
  Math.max(0, Math.min(STREAM_LIMIT, Date.parse(t.expiresAt) - Date.now()));

export async function completedUpload(tx: Tx, g: FolderGeneration, purpose: Row["purpose"]) {
  const [row] = await tx
    .select()
    .from(transfers)
    .where(
      and(
        eq(transfers.preparationId, g.preparationId),
        eq(transfers.purpose, purpose),
        eq(transfers.direction, "upload"),
        isNotNull(transfers.completedAt),
        isNull(transfers.supersededAt),
        isNull(transfers.purgedAt),
      ),
    );
  return row;
}
/** Called only in the dispatch/release transaction. There is never a storage
 * target, a path or an access token on Device Link. */
export async function createDownload(
  tx: Tx,
  s: FolderServices,
  g: FolderGeneration,
  purpose: Row["purpose"],
  operationId: string,
) {
  const src = await completedUpload(tx, g, purpose);
  if (!src) throw Error("Missing verified upload");
  const { revision, objectId, bytes, sha256, manifestSha256 } = src;
  await tx.insert(transfers).values({
    ...generationKey(g),
    revision,
    objectId,
    bytes,
    sha256,
    manifestSha256,
    direction: "download",
    operationId,
    purpose,
    expiresAt: new Date(Date.now() + L.claimMs).toISOString(),
  });
  if (purpose === "snapshot") {
    if (g.phase !== "preparation") throw Error("Invalid preparation");
    await enqueueFolderCommand(tx, s.hub, g.serviceDeviceId, { action: "stage", operationId, generation: g });
  } else {
    await enqueueFolderCommand(tx, s.hub, g.originDeviceId, {
      action: "release",
      operationId,
      generation: g,
    });
  }
}
async function authorize(tx: Tx, s: FolderServices, ctx: DirectedFolder, r: Row) {
  const { root, lease, command } = ctx;
  const { generation: g } = command;
  if (!s.storage || !ctx.current() || r.revision !== lease.revision || r.purgedAt) return false;
  if (r.purpose === "snapshot") {
    if (
      lease.phase !== "preparing" ||
      !lease.frozenAt ||
      root.revokedAt ||
      root.revision !== r.revision ||
      root.confirmedRevision !== r.revision ||
      lease.stopId
    )
      return false;
    const intent = FolderLeaseIntent.safeParse(lease.intent);
    if (
      !intent.success ||
      r.sha256 !== intent.data.sha256 ||
      r.bytes !== intent.data.bytes ||
      r.manifestSha256 !== lease.baseline
    )
      return false;
    const target = await authorizeFolderTarget(tx, s, lease);
    if (!target || target.audience.hash !== lease.audienceHash) return false;
    const [frozen] = await tx
      .select()
      .from(receipts)
      .where(and(eq(receipts.preparationId, g.preparationId), eq(receipts.kind, "frozen")));
    if (!frozen || frozen.digest !== lease.baseline) return false;
    if (r.direction === "upload")
      return (
        command.action === "freeze" &&
        frozen.operationId === command.operationId &&
        !lease.dispatchedAt &&
        target.current()
      );
    const src = await completedUpload(tx, g, "snapshot");
    return (
      command.action === "stage" &&
      lease.stageId === command.operationId &&
      !!lease.dispatchedAt &&
      src?.objectId === r.objectId &&
      target.current()
    );
  }
  // During closure the service can *only deposit* the already bound result.
  // It cannot read anything further, even when the origin has disconnected.
  if (r.direction === "upload")
    return (
      command.action === "handoff" &&
      !!lease.stopId &&
      (lease.phase === "closing" || lease.phase === "stopped") &&
      !lease.discardedBy &&
      !lease.handoffId
    );
  if (
    command.action !== "release" ||
    lease.phase !== "released" ||
    lease.disposition !== "pending" ||
    !lease.originReleasedAt ||
    lease.releaseId !== command.operationId ||
    !currentReviewConsent(s, root, r.revision)
  )
    return false;
  const [writer] = await tx
    .select({ id: leases.preparationId })
    .from(leases)
    .where(
      and(
        eq(leases.folderId, g.folderId),
        ne(leases.preparationId, g.preparationId),
        isNull(leases.originReleasedAt),
      ),
    )
    .limit(1);
  if (writer) return false;
  const [result] = await tx.select().from(results).where(eq(results.preparationId, g.preparationId));
  return (
    !!result &&
    !result.purgedAt &&
    !result.decidedAt &&
    Date.parse(result.expiresAt) > Date.now() &&
    result.objectId === r.objectId &&
    result.bytes === r.bytes &&
    result.sha256 === r.sha256 &&
    result.manifestSha256 === r.manifestSha256 &&
    (await decideFolder(tx, s.permissions, {
      action: "transfer",
      deviceId: root.deviceId,
      ownerId: g.ownerId,
    }))
  );
}
/** Each retry gets its own row, single-use claim and upload key. Only the
 * original row names a device command, which remains the immutable logical
 * operation. Rotate while holding the lease lock so a delayed writer cannot
 * publish an earlier attempt over a newer one. */
async function attempts(tx: Tx, s: FolderServices, ctx: DirectedFolder) {
  const { operationId, generation } = ctx.command;
  const [original] = await tx
    .select()
    .from(transfers)
    .where(
      and(eq(transfers.preparationId, generation.preparationId), eq(transfers.operationId, operationId)),
    );
  if (!original || !(await authorize(tx, s, ctx, original)) || !ctx.current()) return null;
  const rows = await tx
    .select()
    .from(transfers)
    .where(
      and(
        eq(transfers.preparationId, original.preparationId),
        eq(transfers.purpose, original.purpose),
        eq(transfers.direction, original.direction),
      ),
    )
    .limit(ATTEMPTS + 1)
    .for("update");
  if (rows.length > ATTEMPTS || rows.some((r) => !bound(r, original))) return null;
  const active = rows.filter(live);
  if (active.length > 1) return null;
  return { original, rows, current: active[0] };
}
const iso = () => new Date().toISOString();
export function prepareTransfer(s: FolderServices, ref: DeviceOperation, input: FolderTransferRequest) {
  return withFolderCommand<FolderTransferStatus>(
    s,
    ref,
    async (tx, ctx) => {
      const history = await attempts(tx, s, ctx);
      if (!history) return null;
      const { original, rows, current } = history;
      if (input.reviewRevision !== describe(ctx, original).reviewRevision) return null;
      const retry = !!input.previous && input.previous === current?.id;
      if (input.previous && !rows.some((r) => r.id === input.previous)) return null;
      if (current?.completedAt && (!retry || current.direction === "upload"))
        return { state: "complete", transfer: describe(ctx, current) };
      if (current && !expired(current) && !current.completedAt) {
        if (!current.claimedAt) return { state: "ready", transfer: describe(ctx, current) };
        if (Date.parse(current.claimedAt) + STREAM_LIMIT > Date.now())
          return { state: "busy", transfer: describe(ctx, current) };
      }
      if (rows.length >= ATTEMPTS) return null;
      if (
        original.direction === "upload" &&
        !(await canReserveObject(tx, ctx.lease.ownerUserId, original.bytes, "retry"))
      )
        return null;
      if (current)
        await tx.update(transfers).set({ supersededAt: iso() }).where(eq(transfers.id, current.id));
      const { revision, bytes, sha256, manifestSha256, purpose, direction } = original;
      const [newRow] = await tx
        .insert(transfers)
        .values({
          ...generationKey(ctx.command.generation),
          revision,
          bytes,
          sha256,
          manifestSha256,
          purpose,
          direction,
          objectId: direction === "upload" ? randomUUID() : original.objectId,
          operationId: randomUUID(),
          expiresAt: new Date(Date.now() + L.claimMs).toISOString(),
        })
        .returning();
      if (!newRow) throw Error("Failed to reserve a new claim");
      if (newRow.direction === "upload")
        await watchFolderObject(tx, s, newRow.preparationId, newRow.objectId);
      return { state: "ready", transfer: describe(ctx, newRow) };
    },
    input.generation,
  );
}
export interface TransferProof {
  claimId: string;
  digest: string;
  direction: Row["direction"];
  length?: number;
}
export function claimTransfer(s: FolderServices, ref: DeviceOperation, proof: TransferProof) {
  return withFolderCommand(s, ref, async (tx, ctx) => {
    const r = (await attempts(tx, s, ctx))?.current;
    if (
      !r ||
      r.claimedAt ||
      r.completedAt ||
      expired(r) ||
      r.id !== proof.claimId ||
      r.direction !== proof.direction ||
      (r.direction === "upload" && proof.length !== r.bytes)
    )
      return null;
    const t = describe(ctx, r);
    if (transferDigest(t) !== proof.digest || !ctx.current()) return null;
    await tx.update(transfers).set({ claimedAt: iso() }).where(eq(transfers.id, r.id));
    await folderAudit(
      tx,
      s,
      "claim_" + t.purpose + "_" + t.direction,
      ctx.root.id,
      ref.device.deviceId,
      true,
      "device",
    );
    return t;
  });
}
export function finishTransfer(
  s: FolderServices,
  ref: DeviceOperation,
  t: FolderTransfer,
  verified: boolean,
) {
  return withFolderCommand(
    s,
    ref,
    async (tx, ctx) => {
      const history = await attempts(tx, s, ctx);
      const r = history?.current;
      if (!r?.claimedAt || r.id !== t.claimId || transferDigest(describe(ctx, r)) !== transferDigest(t))
        return false;
      if (r.completedAt) return true;
      const ok =
        verified && !expired(r) && ctx.current() && Date.parse(r.claimedAt) + STREAM_LIMIT > Date.now();
      await tx
        .update(transfers)
        .set(ok ? { completedAt: iso() } : { supersededAt: iso() })
        .where(eq(transfers.id, r.id));
      await folderAudit(tx, s, t.purpose + "_" + t.direction, ctx.root.id, ref.device.deviceId, ok, "device");
      return ok;
    },
    t.generation,
  );
}
