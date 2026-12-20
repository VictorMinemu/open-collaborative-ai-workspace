import { randomUUID } from "node:crypto";
import {
  canonicalJson,
  FolderApplyReceipt,
  FolderForgetGrant,
  FolderLeaseIntent,
  FolderPendingResults,
  type FolderResultDiscard,
  FolderResultGrant,
  type FolderResultRef,
} from "@ocw/contracts";
import {
  deviceCommands,
  localFolderLeases as leases,
  localFolderReceipts as receipts,
  localFolderResults as results,
  type Tx,
  tenantOf,
  localFolderTransfers as transfers,
} from "@ocw/db";
import { and, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { sha256Hex } from "../../lib/crypto";
import { enqueueFolderCommand } from "./commands";
import type { DeviceOperation, DirectedFolder } from "./directed";
import {
  currentReviewConsent,
  decideFolder,
  type FolderRow,
  type FolderServices,
  folderAudit,
  folderChanged,
  lockFolder,
} from "./grants";
import { hasLiveApply } from "./holds";
import { type FolderLease, generationKey, generationOf, lockLease } from "./leases";
import { followupId, HandoffFacts } from "./proof";
import { finishFolderCommand } from "./release";

type ResultRow = typeof results.$inferSelect;
export type LockedResult = { root: FolderRow; l: FolderLease; result: ResultRow };
export async function lockResult(
  tx: Tx,
  resultId: string,
  ref: FolderResultRef,
): Promise<LockedResult | null> {
  const ownerId = tenantOf(tx).userId;
  if (!ownerId) return null;
  const [hint] = await tx
    .select({ folderId: results.folderId })
    .from(results)
    .where(
      and(
        eq(results.id, resultId),
        eq(results.preparationId, ref.preparationId),
        eq(results.ownerUserId, ownerId),
        eq(results.originDeviceId, ref.originDeviceId),
        eq(results.generation, ref.generation),
      ),
    );
  const root = hint && (await lockFolder(tx, hint.folderId));
  const l = root && (await lockLease(tx, ref.preparationId));
  if (
    !root ||
    !l ||
    l.folderId !== root.id ||
    l.ownerUserId !== ownerId ||
    l.originDeviceId !== root.deviceId ||
    l.generation !== ref.generation ||
    l.phase !== "released"
  )
    return null;
  const [result] = await tx
    .select()
    .from(results)
    .where(and(eq(results.id, resultId), eq(results.preparationId, l.preparationId)))
    .for("update");
  if (!result || l.handoffId !== result.handoffId) return null;
  return { l, root, result };
}
export const finalOutcome = z.strictObject({ kind: z.literal("outcome"), receipt: FolderApplyReceipt });
export async function reviewItems(tx: Tx, result: ResultRow) {
  const rows = await tx
    .select({ kind: receipts.kind, id: receipts.operationId, body: receipts.outcomes })
    .from(receipts)
    .where(
      and(eq(receipts.preparationId, result.preparationId), inArray(receipts.kind, ["handoff", "applied"])),
    );
  const facts = HandoffFacts.parse(rows.find((r) => r.kind === "handoff" && r.id === result.handoffId)?.body);
  const done = new Map<string, "applied" | "kept">();
  for (const r of rows) {
    if (r.kind !== "applied") continue;
    const v = finalOutcome.safeParse(r.body);
    if (
      !v.success ||
      v.data.receipt.resultId !== result.id ||
      v.data.receipt.generation !== result.generation
    )
      continue;
    for (const item of v.data.receipt.items)
      if (item.outcome === "applied" || item.outcome === "kept") done.set(item.itemId, item.outcome);
  }
  return facts.itemIds.map((itemId) => ({ itemId, outcome: done.get(itemId) ?? ("pending" as const) }));
}

export async function pendingResults(tx: Tx, s: FolderServices, originDeviceId: string) {
  const ownerId = tenantOf(tx).userId;
  if (
    !ownerId ||
    !(await decideFolder(tx, s.permissions, { ownerId, deviceId: originDeviceId, action: "manage" }))
  )
    return { results: [] };
  const rows = await tx
    .select({ result: results })
    .from(results)
    .innerJoin(leases, eq(leases.preparationId, results.preparationId))
    .where(
      and(
        eq(results.ownerUserId, ownerId),
        eq(results.originDeviceId, originDeviceId),
        eq(leases.phase, "released"),
        eq(leases.disposition, "pending"),
        isNull(results.purgedAt),
        isNull(results.decidedAt),
        sql`${results.expiresAt}>clock_timestamp()`,
      ),
    )
    .orderBy(desc(leases.releasedAt));
  const active = [];
  for (const { result: r } of rows) {
    const remaining = (await reviewItems(tx, r)).filter((item) => item.outcome === "pending").length;
    if (remaining && Date.parse(r.expiresAt) > Date.now())
      active.push({
        disposition: "pending",
        resultId: r.id,
        generation: r.generation,
        preparationId: r.preparationId,
        folderId: r.folderId,
        originDeviceId,
        remaining,
        expiresAt: new Date(r.expiresAt).toISOString(),
      });
  }
  return FolderPendingResults.parse({ results: active });
}

/** The local daemon must re-fetch permission after a reconnect, even with
 * verified inert bytes. An unrelated active writer keeps comparisons out. */
export async function resultGrant(tx: Tx, s: FolderServices, ref: DeviceOperation, locked: LockedResult) {
  const { root, l, result: r } = locked;
  const link = s.hub.folderConnection(l.originDeviceId);
  if (
    !link?.capabilities.source ||
    link.id !== ref.linkId ||
    ref.device.organizationId !== l.organizationId ||
    ref.device.ownerUserId !== l.ownerUserId ||
    ref.device.deviceId !== l.originDeviceId ||
    !currentReviewConsent(s, root, l.revision) ||
    !l.originReleasedAt ||
    !l.releaseId ||
    l.disposition !== "pending" ||
    r.decidedAt ||
    r.purgedAt ||
    !r.objectId ||
    !(await decideFolder(tx, s.permissions, {
      action: "transfer",
      ownerId: l.ownerUserId,
      deviceId: l.originDeviceId,
    }))
  )
    return null;
  const [active] = await tx
    .select({ id: leases.preparationId })
    .from(leases)
    .where(
      and(
        eq(leases.folderId, l.folderId),
        ne(leases.preparationId, l.preparationId),
        isNull(leases.originReleasedAt),
      ),
    )
    .limit(1);
  if (active) return null;
  const items = await reviewItems(tx, r);
  if (!link.current() || Date.parse(r.expiresAt) <= Date.now()) return null;
  return FolderResultGrant.parse({
    resultId: r.id,
    generation: generationOf(l),
    releaseId: l.releaseId,
    revision: l.revision,
    ...(root.revision !== l.revision ? { reviewRevision: root.revision } : {}),
    baseline: l.baseline,
    content: { bytes: r.bytes, sha256: r.sha256, manifestSha256: r.manifestSha256 },
    createdAt: new Date(r.createdAt).toISOString(),
    expiresAt: new Date(r.expiresAt).toISOString(),
    items,
  });
}
export async function ensureForget(tx: Tx, s: FolderServices, l: FolderLease) {
  if (
    !l.releaseId ||
    !l.originReleasedAt ||
    l.phase !== "released" ||
    l.disposition === "pending" ||
    l.disposition === "waiting"
  )
    return;
  const id = followupId(l.releaseId, "forget");
  const [sent] = await tx
    .select({ id: deviceCommands.id })
    .from(deviceCommands)
    .where(and(eq(deviceCommands.id, id), eq(deviceCommands.deviceId, l.originDeviceId)));
  if (!sent)
    await enqueueFolderCommand(tx, s.hub, l.originDeviceId, {
      action: "forget",
      operationId: id,
      generation: generationOf(l),
    });
}
export async function forgetGrant(tx: Tx, ctx: DirectedFolder) {
  const { command: c, lease: l } = ctx;
  if (
    c.action !== "forget" ||
    !l.releaseId ||
    !l.originReleasedAt ||
    c.operationId !== followupId(l.releaseId, "forget") ||
    l.phase !== "released" ||
    l.disposition === "pending" ||
    l.disposition === "waiting" ||
    !ctx.current()
  )
    return null;
  const [r] = await tx
    .select({ sha256: results.sha256 })
    .from(results)
    .where(eq(results.preparationId, l.preparationId));
  const intent = FolderLeaseIntent.parse(l.intent);
  return FolderForgetGrant.parse({
    generation: c.generation,
    forgetId: c.operationId,
    releaseId: l.releaseId,
    startId: l.startId,
    baseline: l.baseline,
    sourceSha256: intent.sha256,
    resultSha256: r?.sha256 ?? null,
    disposition: l.disposition,
  });
}
export async function forgotten(tx: Tx, s: FolderServices, ctx: DirectedFolder, proof: FolderForgetGrant) {
  const grant = await forgetGrant(tx, ctx);
  if (!grant || !ctx.current() || canonicalJson(grant) !== canonicalJson(proof)) return false;
  const digest = sha256Hex(canonicalJson(proof)),
    g = grant.generation;
  const [saved] = await tx
    .select({ digest: receipts.digest })
    .from(receipts)
    .where(
      and(
        eq(receipts.preparationId, g.preparationId),
        eq(receipts.kind, "cleanup"),
        eq(receipts.operationId, grant.forgetId),
      ),
    );
  if (saved) return saved.digest === digest;
  await tx.insert(receipts).values({
    ...generationKey(g),
    sessionId: ctx.lease.sessionId,
    operationId: grant.forgetId,
    kind: "cleanup",
    digest,
  });
  await finishFolderCommand(tx, g.originDeviceId, grant.forgetId);
  await folderAudit(tx, s, "origin_cleanup", g.folderId, g.originDeviceId, true, "device");
  return true;
}

/** Caller holds root, generation and result. Expiry and discard invalidate
 * every unclaimed reader. An active stream retains its storage hold only. */
export async function disposeResult(
  tx: Tx,
  s: FolderServices,
  locked: LockedResult,
  disposition: "applied" | "discarded" | "expired",
  now = Date.now(),
) {
  const { root, l, result: r } = locked;
  if (l.phase !== "released" || l.disposition !== "pending" || r.decidedAt || r.purgedAt || !l.releaseId)
    return false;
  const stamp = new Date(now).toISOString();
  const [closed] = await tx
    .update(leases)
    .set({ disposition, ...(disposition === "discarded" ? { discardedBy: l.ownerUserId } : {}) })
    .where(and(eq(leases.preparationId, l.preparationId), eq(leases.disposition, "pending")))
    .returning();
  if (!closed) return false;
  await tx.update(results).set({ decidedAt: stamp }).where(eq(results.id, r.id));
  await tx
    .update(transfers)
    .set({ supersededAt: stamp })
    .where(
      and(
        eq(transfers.preparationId, l.preparationId),
        eq(transfers.purpose, "result"),
        eq(transfers.direction, "download"),
        isNull(transfers.supersededAt),
        isNull(transfers.claimedAt),
      ),
    );
  await ensureForget(tx, s, closed);
  await folderAudit(tx, s, "result_" + disposition, l.folderId, l.originDeviceId, true);
  await folderChanged(tx, s, root);
  return true;
}
export async function discardPendingResult(
  tx: Tx,
  s: FolderServices,
  id: string,
  request: FolderResultDiscard,
) {
  const locked = await lockResult(tx, id, request);
  if (!locked || !request.confirm) return false;
  const { l, result } = locked;
  if (
    !(await decideFolder(tx, s.permissions, {
      action: "manage",
      ownerId: l.ownerUserId,
      deviceId: l.originDeviceId,
    }))
  )
    return false;
  if (l.disposition === "discarded") return l.discardedBy === l.ownerUserId;
  if (await hasLiveApply(tx, l.folderId)) return false;
  if (
    l.disposition !== "pending" ||
    result.decidedAt ||
    result.purgedAt ||
    Date.parse(result.expiresAt) <= Date.now()
  )
    return false;
  const g = generationOf(l);
  await tx.insert(receipts).values({
    ...generationKey(g),
    kind: "discard",
    sessionId: l.sessionId,
    stopId: l.stopId,
    operationId: randomUUID(),
    digest: sha256Hex(canonicalJson({ resultId: id, generation: g, action: "discard_return" })),
  });
  return disposeResult(tx, s, locked, "discarded");
}
