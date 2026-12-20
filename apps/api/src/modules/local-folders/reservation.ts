import { canonicalJson, FolderStaged, FolderStageGrant, IdParams, Ok } from "@ocw/contracts";
import { FolderExportStart, FolderGenerationRequest } from "@ocw/contracts/folder-native";
import {
  localFolderLeases as leases,
  localFolderProjects,
  projects,
  localFolderReceipts as receipts,
  type Tx,
  localFolderTransfers as transfers,
} from "@ocw/db";
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import type { App } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { conflict, notFound } from "../../lib/errors";
import { type DeviceRef, deviceJwtOnly } from "../device";
import { folderServiceDeadline } from "./deadlines";
import { type DeviceOperation, type DirectedFolder, withFolderCommand } from "./directed";
import { type FolderServices, folderAudit, folderChanged } from "./grants";
import { generationKey } from "./leases";
import { validSnapshot } from "./snapshots";
import { closePreparation } from "./stop";
import { completedUpload } from "./transfers";

async function stageGrant(tx: Tx, s: FolderServices, ctx: DirectedFolder) {
  const { command: c, lease: l } = ctx;
  if (
    c.action !== "stage" ||
    l.stageId !== c.operationId ||
    !l.dispatchedAt ||
    !l.frozenAt ||
    l.phase !== "preparing" ||
    l.sessionId ||
    l.stopId
  )
    return null;
  const intent = FolderExportStart.safeParse(l.intent);
  if (!intent.success || !(await validSnapshot(tx, s, intent.data))) return null;
  const upload = await completedUpload(tx, c.generation, "snapshot");
  const deadline = folderServiceDeadline(Date.parse(l.dispatchedAt), "stage");
  if (
    !upload ||
    upload.sha256 !== intent.data.sha256 ||
    upload.manifestSha256 !== l.baseline ||
    upload.bytes !== intent.data.bytes ||
    !Number.isFinite(deadline) ||
    deadline <= Date.now() ||
    !ctx.current()
  )
    return null;
  return FolderStageGrant.parse({
    generation: c.generation,
    stageId: l.stageId,
    revision: l.revision,
    baseline: l.baseline,
    sha256: upload.sha256,
    bytes: upload.bytes,
    files: intent.data.files,
    runtime: l.runtime,
    model: l.model,
    deadline: new Date(deadline).toISOString(),
  });
}

async function reserveFolderProject(tx: Tx, s: FolderServices, ctx: DirectedFolder, proof: FolderStaged) {
  const { lease: l, root } = ctx,
    g = proof.generation;
  if (!s.startSession || !(await stageGrant(tx, s, ctx))) throw Error("Preparation no longer eligible");
  const intent = FolderExportStart.parse(l.intent);
  const now = new Date().toISOString();
  await tx.insert(receipts).values({
    ...generationKey(g),
    kind: "staged",
    operationId: proof.stageId,
    digest: sha256Hex(canonicalJson(proof)),
  });
  await tx
    .update(leases)
    .set({ phase: "staged", lastContactAt: now })
    .where(eq(leases.preparationId, l.preparationId));
  const [privateProject] = await tx
    .insert(projects)
    .values({
      organizationId: g.organizationId,
      deviceId: g.serviceDeviceId,
      createdBy: g.ownerId,
      name: "Private folder",
      localId: "folder:" + g.preparationId,
      git: false,
      folderPreparationId: g.preparationId,
    })
    .returning({ id: projects.id });
  if (!privateProject) throw Error("Reservation failed");
  const projectId = privateProject.id;
  await tx.insert(localFolderProjects).values({ ...generationKey(g), projectId });
  const { runtime, model, payerHash } = intent;
  const result = await s.startSession(
    tx,
    { organizationId: g.organizationId, userId: g.ownerId, clientKind: "desktop" },
    {
      deviceId: g.serviceDeviceId,
      projectId,
      runtime,
      model,
      title: "Private folder",
      worktree: false,
      visibility: { kind: "owner" },
    },
    { folder: { generation: g, projectId, runtime, model, payerHash } },
  );
  if (!result.ok || !ctx.current()) throw Error("Reservation could not bind");
  const [bound] = await tx
    .select({ id: leases.sessionId, phase: leases.phase })
    .from(leases)
    .where(eq(leases.preparationId, l.preparationId));
  if (bound?.id !== result.session.id || bound.phase !== "executing") throw Error("Unverified binding");
  await folderAudit(tx, s, "staged", root.id, l.serviceDeviceId, true, "device");
  await folderChanged(tx, s, root);
}

/** Replays after binding acknowledge only the original committed receipt.
 * Wrong metadata, a stale generation or an incomplete download cannot close
 * someone else's work or make a second project. */
export async function acknowledgeFolderStage(s: FolderServices, ref: DeviceOperation, proof: FolderStaged) {
  if (ref.operationId !== proof.stageId || ref.device.deviceId !== proof.generation.serviceDeviceId)
    return null;
  let binding = false;
  try {
    return await withFolderCommand(
      s,
      ref,
      async (tx, ctx) => {
        const { command: c, lease: l } = ctx;
        if (c.action !== "stage" || l.stageId !== proof.stageId || l.baseline !== proof.baseline) return null;
        if (l.sessionId) {
          const [saved] = await tx
            .select()
            .from(receipts)
            .where(and(eq(receipts.preparationId, l.preparationId), eq(receipts.kind, "staged")));
          return saved?.operationId === proof.stageId && saved.digest === sha256Hex(canonicalJson(proof))
            ? true
            : null;
        }
        if (l.phase !== "preparing" || !l.dispatchedAt || l.stopId) return null;
        const [transfer] = await tx
          .select()
          .from(transfers)
          .where(
            and(
              eq(transfers.preparationId, l.preparationId),
              eq(transfers.direction, "download"),
              eq(transfers.purpose, "snapshot"),
              isNull(transfers.supersededAt),
              isNull(transfers.purgedAt),
              isNotNull(transfers.completedAt),
            ),
          );
        if (!transfer || transfer.sha256 !== proof.sha256 || transfer.manifestSha256 !== proof.baseline)
          return null;
        binding = true;
        await reserveFolderProject(tx, s, ctx, proof);
        return true;
      },
      proof.generation,
      "stage-receipt",
    );
  } catch (error) {
    if (!binding) throw error;
    await withFolderCommand(
      s,
      ref,
      (tx, ctx) => closePreparation(tx, s, ctx.lease, ctx.root, "start_failed"),
      proof.generation,
    );
    return false;
  }
}
export function registerStageRoutes(app: App, s: FolderServices) {
  const device = { config: { authz: "device" as const }, onRequest: deviceJwtOnly(s.core, s.permissions) };
  const base = "/runtime/local-folders/stages/:id/";
  app.post(
    base + "grant",
    {
      ...device,
      schema: {
        params: IdParams,
        body: FolderGenerationRequest,
        response: { 200: FolderStageGrant },
        hide: true,
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const ref = {
        device: req.device as DeviceRef,
        linkId: String(req.headers["x-ocw-folder-link"] ?? ""),
        operationId: req.params.id,
      };
      const grant = await withFolderCommand(s, ref, (tx, ctx) => stageGrant(tx, s, ctx), req.body.generation);
      if (!grant) throw notFound();
      return grant;
    },
  );
  app.post(
    base + "staged",
    { ...device, schema: { params: IdParams, body: FolderStaged, response: { 200: Ok }, hide: true } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const ref = {
        device: req.device as DeviceRef,
        linkId: String(req.headers["x-ocw-folder-link"] ?? ""),
        operationId: req.params.id,
      };
      const result = await acknowledgeFolderStage(s, ref, req.body);
      if (result === false) throw conflict("Check the server status before retrying.", "folder_closing");
      if (!result) throw notFound();
      return { ok: true as const };
    },
  );
}
