import { randomUUID } from "node:crypto";
import {
  canonicalJson,
  FolderHandoff,
  FolderHandoffGrant,
  FolderHandoffReceipt,
  FolderHandoffStatus,
  type FolderResultContent,
  IdParams,
  FOLDER_LIMITS as L,
} from "@ocw/contracts";
import { FolderGenerationRequest } from "@ocw/contracts/folder-native";
import {
  localFolderLeases as leases,
  localFolderReceipts as receipts,
  localFolderResults as results,
  type Tx,
  localFolderTransfers as transfers,
} from "@ocw/db";
import { and, eq } from "drizzle-orm";
import type { App } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { conflict, notFound } from "../../lib/errors";
import { type DeviceRef, deviceJwtOnly } from "../device";
import { sharedTransferSlots } from "../work-session";
import { canReserveObject } from "./capacity";
import { type DeviceOperation, type DirectedFolder, withFolderCommand } from "./directed";
import { type FolderServices, folderAudit, folderChanged } from "./grants";
import { generationKey } from "./leases";
import { closureOf, followupId, validStopSignature } from "./proof";
import { finishFolderCommand, releaseFolderGeneration } from "./release";
import { completedUpload, folderObjectKey } from "./transfers";
import { verifyResultObject } from "./verify-result";
import { watchFolderObject } from "./watch-object";

type Transfer = typeof transfers.$inferSelect;
const closeDigest = (p: FolderHandoff) => sha256Hex(canonicalJson(p.stop));
function handoffGrant(ctx: DirectedFolder) {
  const { lease: l, command: c } = ctx;
  const closure = closureOf(l);
  if (
    !closure ||
    !ctx.current() ||
    l.discardedBy ||
    c.action !== "handoff" ||
    c.operationId !== followupId(closure.stopId, "handoff")
  )
    return null;
  return { closure, handoffId: c.operationId };
}
async function authorized(tx: Tx, ctx: DirectedFolder, claim: FolderHandoff) {
  const grant = handoffGrant(ctx),
    l = ctx.lease;
  if (
    !grant ||
    claim.handoffId !== grant.handoffId ||
    canonicalJson(grant.closure) !== canonicalJson(claim.stop.evidence.closure) ||
    !validStopSignature(claim.stop)
  )
    return false;
  if (l.stoppedAt) {
    const [r] = await tx
      .select({ digest: receipts.digest })
      .from(receipts)
      .where(and(eq(receipts.preparationId, l.preparationId), eq(receipts.kind, "stopped")));
    if (r?.digest !== closeDigest(claim)) return false;
  }
  return ctx.current();
}
function matching(t: Transfer, content: FolderResultContent) {
  return (
    t.direction === "upload" &&
    t.purpose === "result" &&
    t.bytes === content.bytes &&
    t.manifestSha256 === content.manifestSha256 &&
    t.sha256 === content.sha256
  );
}
async function recorded(tx: Tx, ctx: DirectedFolder, claim: FolderHandoff) {
  const l = ctx.lease;
  if (l.handoffId !== claim.handoffId) return null;
  const [saved] = await tx
    .select({ bytes: results.bytes, digest: receipts.digest })
    .from(results)
    .innerJoin(
      receipts,
      and(eq(results.preparationId, receipts.preparationId), eq(results.handoffId, receipts.operationId)),
    )
    .where(
      and(
        eq(results.preparationId, l.preparationId),
        eq(results.handoffId, claim.handoffId),
        eq(receipts.kind, "handoff"),
      ),
    );
  if (!saved || saved.digest !== sha256Hex(canonicalJson(claim))) return null;
  return FolderHandoffReceipt.parse({ retained: true, handoffId: claim.handoffId, empty: saved.bytes === 0 });
}

async function prepare(
  tx: Tx,
  s: FolderServices,
  ctx: DirectedFolder,
  claim: FolderHandoff,
): Promise<FolderHandoffStatus | null> {
  if (!(await authorized(tx, ctx, claim)) || !s.storage) return null;
  const { lease: l, command: c } = ctx;
  if (l.handoffId) return (await recorded(tx, ctx, claim)) ? { state: "retained" } : null;
  if (!claim.content) return { state: "ready" };
  const [original] = await tx
    .select()
    .from(transfers)
    .where(and(eq(transfers.preparationId, l.preparationId), eq(transfers.operationId, claim.handoffId)));
  if (original) {
    if (!matching(original, claim.content) || original.purgedAt) return null;
    return { state: (await completedUpload(tx, c.generation, "result")) ? "ready" : "upload" };
  }
  if (!(await canReserveObject(tx, l.ownerUserId, claim.content.bytes, "handoff")) || !ctx.current())
    return null;
  const objectId = randomUUID();
  await watchFolderObject(tx, s, l.preparationId, objectId);
  await tx.insert(transfers).values({
    ...generationKey(c.generation),
    revision: l.revision,
    operationId: c.operationId,
    objectId,
    direction: "upload",
    purpose: "result",
    ...claim.content,
    expiresAt: new Date(Date.now() + L.claimMs).toISOString(),
  });
  return { state: "upload" };
}

type Pending = { upload: Transfer | null } | { saved: FolderHandoffReceipt };
async function pending(tx: Tx, ctx: DirectedFolder, claim: FolderHandoff): Promise<Pending | null> {
  if (!(await authorized(tx, ctx, claim))) return null;
  if (ctx.lease.handoffId) {
    const saved = await recorded(tx, ctx, claim);
    return saved ? { saved } : null;
  }
  if (!claim.content) {
    const [other] = await tx
      .select({ id: transfers.id })
      .from(transfers)
      .where(and(eq(transfers.preparationId, ctx.lease.preparationId), eq(transfers.purpose, "result")));
    return other ? null : { upload: null };
  }
  const upload = await completedUpload(tx, ctx.command.generation, "result");
  return upload && matching(upload, claim.content) && upload.revision === ctx.lease.revision
    ? { upload }
    : null;
}

async function acknowledgeHandoff(
  tx: Tx,
  s: FolderServices,
  ctx: DirectedFolder,
  claim: FolderHandoff,
  checked: Transfer | null,
  count: number,
) {
  const answer = await pending(tx, ctx, claim);
  if (!answer) return null;
  if ("saved" in answer) return answer.saved;
  const { upload } = answer;
  if (upload?.id !== checked?.id || upload?.objectId !== checked?.objectId || !ctx.current()) return null;
  const { lease: l, root, command: c } = ctx,
    key = generationKey(c.generation);
  const empty = count === 0;
  const ref =
    !empty && upload
      ? {
          objectId: upload.objectId,
          sha256: upload.sha256,
          manifestSha256: upload.manifestSha256,
          bytes: upload.bytes,
        }
      : { bytes: 0 };
  const now = Date.now();
  await tx.insert(results).values({
    ...key,
    handoffId: claim.handoffId,
    ...ref,
    expiresAt: new Date(now + L.retentionMs).toISOString(),
    ...(empty ? { decidedAt: new Date(now).toISOString() } : {}),
  });
  await tx.insert(receipts).values({
    ...key,
    sessionId: l.sessionId,
    kind: "handoff",
    operationId: claim.handoffId,
    stopId: l.stopId,
    digest: sha256Hex(canonicalJson(claim)),
    outcomes: {
      stopDigest: closeDigest(claim),
      empty,
      itemIds: Array.from({ length: count }, () => randomUUID()),
    },
  });
  await tx
    .update(leases)
    .set({ handoffId: claim.handoffId })
    .where(eq(leases.preparationId, l.preparationId));
  await finishFolderCommand(tx, l.serviceDeviceId, c.operationId);
  await releaseFolderGeneration(tx, s, root, l.preparationId);
  await folderAudit(tx, s, "handoff", l.folderId, l.serviceDeviceId, true, "device");
  await folderChanged(tx, s, root);
  return FolderHandoffReceipt.parse({ handoffId: claim.handoffId, retained: true, empty });
}

/** Never hold the session or generation lock while waiting for Garage or a
 * parser process. Reclaim the same authenticated operation before publishing. */
async function completeHandoff(s: FolderServices, ref: DeviceOperation, claim: FolderHandoff) {
  const g = claim.stop.evidence.closure.generation;
  const check = await withFolderCommand(s, ref, (tx, ctx) => pending(tx, ctx, claim), g);
  if (!check || !s.storage) return null;
  if ("saved" in check) return check.saved;
  let count = 0;
  if (check.upload && claim.content) {
    const release = sharedTransferSlots(s.core).take(g.organizationId);
    if (!release) throw conflict("Try returning the folder again shortly.", "folder_busy");
    try {
      const verified = await verifyResultObject(
        s.storage,
        folderObjectKey(g.organizationId, check.upload.objectId),
        claim.content,
        claim.stop.evidence.closure.baseline,
      );
      count = verified.count;
    } catch {
      await withFolderCommand(
        s,
        ref,
        async (tx, ctx) => {
          if (ctx.lease.handoffId || ctx.lease.discardedBy || !(await authorized(tx, ctx, claim)))
            return null;
          await tx
            .update(leases)
            .set({ stopReason: "return_unavailable" })
            .where(eq(leases.preparationId, g.preparationId));
          await folderAudit(tx, s, "handoff", g.folderId, g.serviceDeviceId, false, "device");
          await folderChanged(tx, s, ctx.root);
          return true;
        },
        g,
      );
      throw conflict(
        "The return could not be verified. The server still has its copy.",
        "folder_return_failed",
      );
    } finally {
      release();
    }
  }
  return withFolderCommand(
    s,
    ref,
    (tx, ctx) => acknowledgeHandoff(tx, s, ctx, claim, check.upload, count),
    g,
  );
}

export function registerHandoffRoutes(app: App, s: FolderServices) {
  const auth = { config: { authz: "device" as const }, onRequest: deviceJwtOnly(s.core, s.permissions) };
  const base = "/runtime/local-folders/handoffs/:id/";
  app.post(
    base + "grant",
    {
      ...auth,
      schema: {
        params: IdParams,
        body: FolderGenerationRequest,
        response: { 200: FolderHandoffGrant },
        hide: true,
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const grant = await withFolderCommand(
        s,
        {
          device: req.device as DeviceRef,
          linkId: String(req.headers["x-ocw-folder-link"] ?? ""),
          operationId: req.params.id,
        },
        async (_tx, ctx) => handoffGrant(ctx),
        req.body.generation,
      );
      if (!grant) throw notFound();
      return grant;
    },
  );
  app.post(
    base + "prepare",
    {
      ...auth,
      schema: { params: IdParams, body: FolderHandoff, response: { 200: FolderHandoffStatus }, hide: true },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const grant = await withFolderCommand(
        s,
        {
          device: req.device as DeviceRef,
          linkId: String(req.headers["x-ocw-folder-link"] ?? ""),
          operationId: req.params.id,
        },
        (tx, ctx) => prepare(tx, s, ctx, req.body),
        req.body.stop.evidence.closure.generation,
      );
      if (!grant) throw notFound();
      return grant;
    },
  );
  app.post(
    base + "complete",
    {
      ...auth,
      schema: { params: IdParams, body: FolderHandoff, response: { 200: FolderHandoffReceipt }, hide: true },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const value = await completeHandoff(
        s,
        {
          device: req.device as DeviceRef,
          linkId: String(req.headers["x-ocw-folder-link"] ?? ""),
          operationId: req.params.id,
        },
        req.body,
      );
      if (!value) throw notFound();
      return value;
    },
  );
}
