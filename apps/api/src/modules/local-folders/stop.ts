import { randomUUID } from "node:crypto";
import {
  canonicalJson,
  type FolderCloseRequest,
  FolderClosure,
  FolderExecution,
  FolderExecutionPermit,
  FolderStopProof,
  IdParams,
  Ok,
  sameFolderGeneration,
} from "@ocw/contracts";
import { FolderGenerationRequest } from "@ocw/contracts/folder-native";
import {
  deviceCommands,
  localFolderLeases as leases,
  localFolderReceipts as receipts,
  type Tx,
  tenantOf,
  localFolderTransfers as transfers,
  workSessions,
} from "@ocw/db";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { App } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { notFound } from "../../lib/errors";
import { type DeviceRef, deviceJwtOnly, withDeviceHttp } from "../device";
import { withSessionCreator } from "../skills";
import { enqueueFolderCommand } from "./commands";
import { folderServiceDeadline } from "./deadlines";
import { type DirectedFolder, withFolderCommand } from "./directed";
import { activeExecution, type BoundSession } from "./execution";
import {
  decideFolder,
  type FolderRow,
  type FolderServices,
  folderAudit,
  folderChanged,
  lockFolder,
} from "./grants";
import { type FolderLease, generationKey, generationOf, lockLease } from "./leases";
import { closureOf, followupId, validStopSignature } from "./proof";
import { finishFolderCommand, releaseFolderGeneration } from "./release";
import { cancelNeverDispatched } from "./snapshots";

type Locked = { lease: FolderLease; root: FolderRow };
export async function retryFolderCommand(tx: Tx, s: FolderServices, deviceId: string, id: string) {
  const [existing] = await tx
    .update(deviceCommands)
    .set({ status: "pending", error: null, ackedAt: null, sentAt: null })
    .where(
      and(
        eq(deviceCommands.id, id),
        eq(deviceCommands.deviceId, deviceId),
        eq(deviceCommands.kind, "folder.command"),
      ),
    )
    .returning({ id: deviceCommands.id });
  if (!existing) throw Error("Missing directed command");
  tenantOf(tx).afterCommit(() => s.hub.requestFlush(deviceId));
}

export async function ensureHandoff(tx: Tx, s: FolderServices, l: FolderLease, retry = false) {
  if (!l.stopId || l.discardedBy || l.handoffId || l.phase === "released") return;
  const operationId = followupId(l.stopId, "handoff");
  const [existing] = await tx
    .select({ id: deviceCommands.id })
    .from(deviceCommands)
    .where(
      and(
        eq(deviceCommands.id, operationId),
        eq(deviceCommands.deviceId, l.serviceDeviceId),
        eq(deviceCommands.kind, "folder.command"),
      ),
    );
  if (!existing)
    await enqueueFolderCommand(tx, s.hub, l.serviceDeviceId, {
      action: "handoff",
      operationId,
      generation: generationOf(l),
    });
  else if (retry) await retryFolderCommand(tx, s, l.serviceDeviceId, operationId);
}

/** The stop ID stays identical across a lost ack, process restart, service
 * outage, and a later decision to discard. No state here releases a writer. */
async function closeDispatched(tx: Tx, s: FolderServices, { lease: l, root }: Locked, reason: string) {
  if (!l.dispatchedAt || !l.stageId || l.folderId !== root.id) throw Error("Missing folder dispatch");
  if (l.stopId) {
    if (!closureOf(l)) throw Error("Invalid folder closure");
    return l;
  }
  if (!["preparing", "staged", "executing"].includes(l.phase)) throw Error("Invalid folder transition");
  const g = generationOf(l),
    stopId = randomUUID(),
    now = new Date().toISOString();
  const [closed] = await tx
    .update(leases)
    .set({ phase: "closing", stopId, closingAt: now, stopReason: reason })
    .where(eq(leases.preparationId, l.preparationId))
    .returning();
  if (!closed) throw Error("Missing folder generation");
  await tx
    .update(deviceCommands)
    .set({ status: "failed", error: "folder_closed", ackedAt: now })
    .where(
      and(
        eq(deviceCommands.deviceId, l.serviceDeviceId),
        inArray(deviceCommands.status, ["pending", "sent"]),
        or(
          eq(deviceCommands.id, l.stageId),
          l.sessionId ? eq(deviceCommands.workSessionId, l.sessionId) : undefined,
        ),
      ),
    );
  await tx
    .update(transfers)
    .set({ supersededAt: now })
    .where(
      and(
        eq(transfers.preparationId, l.preparationId),
        eq(transfers.purpose, "snapshot"),
        isNull(transfers.completedAt),
        isNull(transfers.supersededAt),
      ),
    );
  await enqueueFolderCommand(tx, s.hub, l.serviceDeviceId, {
    action: "stop",
    operationId: stopId,
    generation: g,
    stopId,
  });
  await folderAudit(
    tx,
    s,
    l.sessionId ? "close_session" : "close_preparation",
    root.id,
    l.serviceDeviceId,
    true,
    tenantOf(tx).userId ? "user" : "device",
  );
  await folderChanged(tx, s, root);
  return closed;
}

export async function closePreparation(
  tx: Tx,
  s: FolderServices,
  l: FolderLease,
  root: FolderRow,
  reason: string,
) {
  if (l.sessionId || !l.dispatchedAt || !l.stageId || l.phase === "released") return false;
  await closeDispatched(tx, s, { lease: l, root }, reason);
  return true;
}

/** Caller holds the session lock. Derive the owner lens from that immutable
 * binding, never from a device or a receipt. Lock session → root → lease. */
export async function closeBoundSession(tx: Tx, s: FolderServices, row: BoundSession, reason: string) {
  const prep = row.folderPreparationId;
  if (!prep || row.startedByAgentId || tenantOf(tx).organizationId !== row.organizationId)
    throw Error("Invalid folder session");
  await withSessionCreator(tx, row.createdBy, async () => {
    const [edge] = await tx
      .select({ folderId: leases.folderId })
      .from(leases)
      .where(and(eq(leases.preparationId, prep), eq(leases.sessionId, row.id)));
    const root = edge && (await lockFolder(tx, edge.folderId));
    const l = root && (await lockLease(tx, prep));
    if (
      !l ||
      !root ||
      l.sessionId !== row.id ||
      l.serviceDeviceId !== row.deviceId ||
      l.ownerUserId !== row.createdBy ||
      root.deviceId !== l.originDeviceId ||
      root.ownerUserId !== row.createdBy
    )
      throw Error("Invalid folder binding");
    await closeDispatched(tx, s, { lease: l, root }, reason);
  });
}

export async function ownerClose(
  tx: Tx,
  s: FolderServices,
  preparationId: string,
  request: FolderCloseRequest,
) {
  const ownerId = tenantOf(tx).userId;
  if (!ownerId) return false;
  const [snapshot] = await tx
    .select()
    .from(leases)
    .where(and(eq(leases.preparationId, preparationId), eq(leases.ownerUserId, ownerId)));
  if (!snapshot || snapshot.generation !== request.generation || snapshot.sessionId !== request.sessionId)
    return false;
  const [row] = snapshot.sessionId
    ? await tx
        .select()
        .from(workSessions)
        .where(
          and(
            eq(workSessions.id, snapshot.sessionId),
            eq(workSessions.folderPreparationId, preparationId),
            eq(workSessions.createdBy, ownerId),
          ),
        )
        .for("update")
    : [];
  if (snapshot.sessionId && !row) return false;
  const root = await lockFolder(tx, snapshot.folderId),
    l = await lockLease(tx, preparationId);
  if (
    !l ||
    !root ||
    l.ownerUserId !== ownerId ||
    l.sessionId !== snapshot.sessionId ||
    l.originDeviceId !== root.deviceId ||
    l.generation !== request.generation ||
    !(await decideFolder(tx, s.permissions, { action: "manage", deviceId: root.deviceId, ownerId }))
  )
    return false;
  if (l.phase === "released")
    return request.action === "discard" ? l.disposition === "discarded" : !!l.handoffId;
  if (!l.dispatchedAt) return cancelNeverDispatched(tx, s, l, root);
  if (l.discardedBy && request.action === "return") return false;
  const current = await closeDispatched(tx, s, { lease: l, root }, request.action);
  if (row) {
    if (!s.finishSession) throw Error("Missing session handler");
    await s.finishSession(tx, row, "owner");
  }
  if (l.stopId && !l.stoppedAt) await retryFolderCommand(tx, s, l.serviceDeviceId, l.stopId);
  if (l.stoppedAt && request.action === "return") await ensureHandoff(tx, s, l, true);
  if (request.action === "discard" && !l.discardedBy) {
    const generation = generationOf(l);
    await tx.insert(receipts).values({
      ...generationKey(generation),
      sessionId: l.sessionId,
      kind: "discard",
      stopId: current.stopId,
      operationId: randomUUID(),
      digest: sha256Hex(canonicalJson({ generation, stopId: current.stopId, ownerId, action: "discard" })),
    });
    await tx
      .update(leases)
      .set({ discardedBy: ownerId, disposition: "discarded" })
      .where(eq(leases.preparationId, preparationId));
    if (current.stopId && !current.handoffId)
      await finishFolderCommand(tx, l.serviceDeviceId, followupId(current.stopId, "handoff"), true);
    await releaseFolderGeneration(tx, s, root, preparationId);
    await folderAudit(tx, s, "discard", root.id, l.originDeviceId, true);
    await folderChanged(tx, s, root);
  }
  return true;
}

export function stopGrant(ctx: DirectedFolder) {
  const { command, lease: l } = ctx;
  if (
    command.action !== "stop" ||
    command.stopId !== l.stopId ||
    command.operationId !== l.stopId ||
    !ctx.current()
  )
    return null;
  return closureOf(l);
}

export async function acknowledgeFolderStop(
  tx: Tx,
  s: FolderServices,
  ctx: DirectedFolder,
  proof: FolderStopProof,
) {
  const { lease: l, root } = ctx,
    closure = stopGrant(ctx);
  if (
    !closure ||
    canonicalJson(closure) !== canonicalJson(proof.evidence.closure) ||
    !validStopSignature(proof)
  )
    return false;
  const digest = sha256Hex(canonicalJson(proof));
  if (l.stoppedAt) {
    const [saved] = await tx
      .select()
      .from(receipts)
      .where(and(eq(receipts.preparationId, l.preparationId), eq(receipts.kind, "stopped")));
    return saved?.digest === digest && saved.stopId === closure.stopId;
  }
  if (l.phase !== "closing" || !ctx.current()) return false;
  await tx.insert(receipts).values({
    ...generationKey(closure.generation),
    kind: "stopped",
    stopId: l.stopId,
    operationId: closure.stopId,
    sessionId: l.sessionId,
    digest,
    outcomes: proof,
  });
  await tx
    .update(leases)
    .set({ phase: "stopped", stoppedAt: sql`now()` })
    .where(eq(leases.preparationId, l.preparationId));
  await finishFolderCommand(tx, l.serviceDeviceId, closure.stopId);
  await ensureHandoff(tx, s, l);
  await releaseFolderGeneration(tx, s, root, l.preparationId);
  await folderAudit(tx, s, "stopped", root.id, l.serviceDeviceId, true, "device");
  await folderChanged(tx, s, root);
  return true;
}

export async function renewExecution(s: FolderServices, d: DeviceRef, linkId: string, g: FolderExecution) {
  const link = s.hub.folderConnection(d.deviceId);
  return withDeviceHttp(s.core, d, null, async (tx) => {
    if (
      !link ||
      link.id !== linkId ||
      !link.proxy ||
      d.organizationId !== g.organizationId ||
      d.deviceId !== g.serviceDeviceId
    )
      return null;
    const [row] = await tx
      .select()
      .from(workSessions)
      .where(and(eq(workSessions.id, g.sessionId), eq(workSessions.deviceId, d.deviceId)))
      .for("update");
    if (!row || row.folderPreparationId !== g.preparationId || row.createdBy !== g.ownerId || !link.current())
      return null;
    return withSessionCreator(tx, row.createdBy, async () => {
      const root = await lockFolder(tx, g.folderId);
      const l = root && (await lockLease(tx, g.preparationId));
      if (
        l?.phase !== "executing" ||
        l.serviceOwnerId !== d.ownerUserId ||
        !sameFolderGeneration(generationOf(l), g)
      )
        return null;
      const permit = await activeExecution(tx, s, row);
      if (!link.current()) return null;
      const now = Date.now();
      if (!permit || !l.lastContactAt || now >= Date.parse(permit.deadline)) {
        if (!s.finishSession) throw Error("Missing session handler");
        await s.finishSession(tx, row, "authority");
        return null;
      }
      const stamp = Math.max(Date.parse(l.lastContactAt), now);
      await tx
        .update(leases)
        .set({ lastContactAt: new Date(stamp).toISOString() })
        .where(eq(leases.preparationId, g.preparationId));
      return FolderExecutionPermit.parse({
        ...permit,
        deadline: new Date(folderServiceDeadline(stamp, "execution")).toISOString(),
      });
    });
  });
}

export function registerStopRoutes(app: App, s: FolderServices) {
  const device = { config: { authz: "device" as const }, onRequest: deviceJwtOnly(s.core, s.permissions) };
  const base = "/runtime/local-folders/stops/:id/";
  app.post(
    base + "grant",
    {
      ...device,
      schema: {
        params: IdParams,
        body: FolderGenerationRequest,
        response: { 200: FolderClosure },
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
        async (tx, ctx) => {
          const closure = stopGrant(ctx);
          if (closure) await ensureHandoff(tx, s, ctx.lease);
          return closure;
        },
        req.body.generation,
      );
      if (!grant) throw notFound();
      return grant;
    },
  );
  app.post(
    base + "stopped",
    { ...device, schema: { params: IdParams, body: FolderStopProof, response: { 200: Ok }, hide: true } },
    async (req) => {
      const proof = req.body;
      const saved = await withFolderCommand(
        s,
        {
          device: req.device as DeviceRef,
          linkId: String(req.headers["x-ocw-folder-link"] ?? ""),
          operationId: req.params.id,
        },
        (tx, ctx) => acknowledgeFolderStop(tx, s, ctx, proof),
        proof.evidence.closure.generation,
      );
      if (!saved) throw notFound();
      return { ok: true as const };
    },
  );
  app.post(
    "/runtime/local-folders/execution/:id/renew",
    {
      ...device,
      schema: {
        params: IdParams,
        body: z.strictObject({ generation: FolderExecution }),
        response: { 200: FolderExecutionPermit },
        hide: true,
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      if (req.params.id !== req.body.generation.sessionId) throw notFound();
      const permit = await renewExecution(
        s,
        req.device as DeviceRef,
        String(req.headers["x-ocw-folder-link"] ?? ""),
        req.body.generation,
      );
      if (!permit) throw notFound();
      return permit;
    },
  );
}
