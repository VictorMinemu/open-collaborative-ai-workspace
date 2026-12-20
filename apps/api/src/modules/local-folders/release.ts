import { randomUUID } from "node:crypto";
import {
  canonicalJson,
  FolderCleanupGrant,
  FolderStopProof,
  IdParams,
  FOLDER_LIMITS as L,
  Ok,
} from "@ocw/contracts";
import { FolderGenerationRequest } from "@ocw/contracts/folder-native";
import {
  deviceCommands,
  localFolderLeases as leases,
  localFolderProjects,
  projects,
  localFolderReceipts as receipts,
  localFolderResults as results,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { App } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { notFound } from "../../lib/errors";
import { type DeviceRef, deviceJwtOnly } from "../device";
import { enqueueFolderCommand } from "./commands";
import { type DirectedFolder, withFolderCommand } from "./directed";
import { type FolderRow, type FolderServices, folderAudit } from "./grants";
import { type FolderLease, generationKey, generationOf, lockLease } from "./leases";
import { closureOf, followupId, HandoffFacts, validStopSignature } from "./proof";
import { completedUpload, createDownload } from "./transfers";
/** Only the authenticated application receipt, recorded under the generation
 * lock, retires delivery of a recovery command. A transport ack cannot. */
export async function finishFolderCommand(tx: Tx, deviceId: string, id: string, obsolete = false) {
  await tx
    .update(deviceCommands)
    .set({
      status: obsolete ? "failed" : "acked",
      error: obsolete ? "folder_closed" : null,
      ackedAt: sql`now()`,
    })
    .where(
      and(
        eq(deviceCommands.id, id),
        eq(deviceCommands.deviceId, deviceId),
        eq(deviceCommands.kind, "folder.command"),
        inArray(deviceCommands.status, ["pending", "sent"]),
      ),
    );
}

async function facts(tx: Tx, l: FolderLease) {
  const closure = closureOf(l);
  if (!closure || !l.stoppedAt || !l.stopId || l.organizationId !== tenantOf(tx).organizationId) return null;
  const all = await tx
    .select()
    .from(receipts)
    .where(
      and(
        eq(receipts.preparationId, l.preparationId),
        eq(receipts.generation, l.generation),
        eq(receipts.stopId, l.stopId),
        l.sessionId ? eq(receipts.sessionId, l.sessionId) : isNull(receipts.sessionId),
        inArray(receipts.kind, ["stopped", "handoff", "discard"]),
      ),
    );
  const stopped = all.find((r) => r.kind === "stopped" && r.operationId === l.stopId);
  const proof = FolderStopProof.safeParse(stopped?.outcomes);
  if (
    !stopped ||
    !proof.success ||
    !validStopSignature(proof.data) ||
    canonicalJson(proof.data.evidence.closure) !== canonicalJson(closure) ||
    sha256Hex(canonicalJson(proof.data)) !== stopped.digest
  )
    return null;
  const stopDigest = stopped.digest;
  const discarded = all.find((r) => r.kind === "discard");
  // A later review decision cannot change the ticket already issued at release.
  if (
    l.discardedBy === l.ownerUserId &&
    discarded &&
    discarded.digest ===
      sha256Hex(
        canonicalJson({
          generation: closure.generation,
          stopId: l.stopId,
          ownerId: l.ownerUserId,
          action: "discard",
        }),
      )
  )
    return { stopDigest, authorization: { kind: "discard" as const }, disposition: "discarded" as const };
  if (
    !l.handoffId ||
    l.handoffId !== followupId(l.stopId, "handoff") ||
    proof.data.evidence.state === "partial"
  )
    return null;
  const handoff = all.find((r) => r.kind === "handoff" && r.operationId === l.handoffId);
  const info = HandoffFacts.safeParse(handoff?.outcomes);
  if (!handoff || !info.success || info.data.stopDigest !== stopDigest) return null;
  const [result] = await tx
    .select()
    .from(results)
    .where(and(eq(results.preparationId, l.preparationId), eq(results.handoffId, l.handoffId)));
  if (!result || info.data.empty !== (result.bytes === 0)) return null;
  if (l.phase !== "released" && result.bytes > 0) {
    const stored = await completedUpload(tx, closure.generation, "result");
    if (
      result.decidedAt ||
      result.purgedAt ||
      !stored ||
      stored.revision !== l.revision ||
      stored.objectId !== result.objectId ||
      stored.sha256 !== result.sha256 ||
      stored.manifestSha256 !== result.manifestSha256 ||
      stored.bytes !== result.bytes
    )
      return null;
  }
  return {
    stopDigest,
    authorization: { kind: "handoff" as const, handoffId: l.handoffId, digest: handoff.digest },
    disposition: info.data.empty ? ("empty" as const) : ("pending" as const),
  };
}

/** Sole release transition after dispatch. Every caller holds root → lease
 * and has just recorded one independent fact. Re-read both while locked. */
export async function releaseFolderGeneration(
  tx: Tx,
  s: FolderServices,
  root: FolderRow,
  preparationId: string,
) {
  const l = await lockLease(tx, preparationId);
  if (
    l?.phase !== "stopped" ||
    !l.dispatchedAt ||
    !l.stopId ||
    l.releaseId ||
    l.folderId !== root.id ||
    root.ownerUserId !== l.ownerUserId ||
    root.deviceId !== l.originDeviceId ||
    (!l.discardedBy && !l.handoffId)
  )
    return false;
  const confirmed = await facts(tx, l);
  if (!confirmed) {
    await tx
      .update(leases)
      .set({ stopReason: "return_unavailable" })
      .where(eq(leases.preparationId, l.preparationId));
    return false;
  }
  const { disposition } = confirmed;
  const releaseId = randomUUID(),
    g = generationOf(l);
  const now = Date.now(),
    releasedAt = new Date(now).toISOString();
  await tx
    .update(leases)
    .set({ phase: "released", disposition, releaseId, releasedAt })
    .where(eq(leases.preparationId, preparationId));
  if (l.handoffId)
    await tx
      .update(results)
      .set({
        expiresAt: new Date(now + L.retentionMs).toISOString(),
        decidedAt: disposition === "pending" ? null : releasedAt,
      })
      .where(and(eq(results.preparationId, preparationId), eq(results.handoffId, l.handoffId)));
  if (disposition === "pending") await createDownload(tx, s, g, "result", releaseId);
  else
    await enqueueFolderCommand(tx, s.hub, g.originDeviceId, {
      generation: g,
      operationId: releaseId,
      action: "release",
    });
  await enqueueFolderCommand(tx, s.hub, g.serviceDeviceId, {
    generation: g,
    operationId: followupId(releaseId, "cleanup"),
    action: "cleanup",
  });
  await folderAudit(tx, s, "release", root.id, g.serviceDeviceId, true, "device");
  // The caller emits the owner invalidation for this transition in the same transaction.
  return true;
}

async function cleanupGrant(tx: Tx, ctx: DirectedFolder) {
  const { lease: l, command: c } = ctx;
  if (
    l.phase !== "released" ||
    !l.stopId ||
    !l.releaseId ||
    !l.dispatchedAt ||
    c.action !== "cleanup" ||
    c.operationId !== followupId(l.releaseId, "cleanup") ||
    !ctx.current()
  )
    return null;
  const f = await facts(tx, l);
  if (!f) return null;
  return FolderCleanupGrant.parse({
    generation: c.generation,
    cleanupId: c.operationId,
    releaseId: l.releaseId,
    stopId: l.stopId,
    stopDigest: f.stopDigest,
    authorization: f.authorization,
  });
}

async function serviceCleaned(tx: Tx, s: FolderServices, ctx: DirectedFolder, proof: FolderCleanupGrant) {
  const grant = await cleanupGrant(tx, ctx);
  if (!grant || canonicalJson(grant) !== canonicalJson(proof) || !ctx.current()) return false;
  const g = grant.generation,
    id = grant.cleanupId,
    digest = sha256Hex(canonicalJson(grant));
  const [saved] = await tx
    .select({ digest: receipts.digest })
    .from(receipts)
    .where(
      and(
        eq(receipts.preparationId, g.preparationId),
        eq(receipts.kind, "cleanup"),
        eq(receipts.operationId, id),
      ),
    );
  if (saved) return saved.digest === digest;
  await tx.insert(receipts).values({
    ...generationKey(g),
    sessionId: ctx.lease.sessionId,
    kind: "cleanup",
    operationId: id,
    stopId: grant.stopId,
    digest,
  });
  if (g.phase === "execution") {
    const now = new Date().toISOString();
    const [retired] = await tx
      .update(localFolderProjects)
      .set({ retiredAt: now })
      .where(
        and(
          eq(localFolderProjects.preparationId, g.preparationId),
          eq(localFolderProjects.serviceDeviceId, g.serviceDeviceId),
          isNull(localFolderProjects.retiredAt),
        ),
      )
      .returning({ id: localFolderProjects.projectId });
    if (!retired) throw Error("Missing private reservation");
    await tx
      .update(projects)
      .set({ removedAt: now })
      .where(
        and(
          eq(projects.id, retired.id),
          eq(projects.folderPreparationId, g.preparationId),
          eq(projects.deviceId, g.serviceDeviceId),
        ),
      );
  }
  await finishFolderCommand(tx, g.serviceDeviceId, id);
  await folderAudit(tx, s, "service_cleanup", g.folderId, g.serviceDeviceId, true, "device");
  return true;
}

export function registerCleanupRoutes(app: App, s: FolderServices) {
  const auth = { config: { authz: "device" as const }, onRequest: deviceJwtOnly(s.core, s.permissions) };
  const path = "/runtime/local-folders/cleanup/:id/";
  app.post(
    path + "grant",
    {
      ...auth,
      schema: {
        params: IdParams,
        body: FolderGenerationRequest,
        response: { 200: FolderCleanupGrant },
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
        cleanupGrant,
        req.body.generation,
      );
      if (!grant) throw notFound();
      return grant;
    },
  );
  app.post(
    path + "cleaned",
    { ...auth, schema: { params: IdParams, body: FolderCleanupGrant, response: { 200: Ok }, hide: true } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const ok = await withFolderCommand(
        s,
        {
          device: req.device as DeviceRef,
          linkId: String(req.headers["x-ocw-folder-link"] ?? ""),
          operationId: req.params.id,
        },
        (tx, ctx) => serviceCleaned(tx, s, ctx, req.body),
        req.body.generation,
      );
      if (!ok) throw notFound();
      return { ok: true as const };
    },
  );
}
