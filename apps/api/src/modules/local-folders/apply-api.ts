import {
  canonicalJson,
  FolderApplyIntent,
  FolderApplyPermit,
  FolderApplyReport,
  IdParams,
  FOLDER_LIMITS as L,
  Ok,
} from "@ocw/contracts";
import { localFolderReceipts as receipts, type Tx } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { App } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { notFound } from "../../lib/errors";
import { type DeviceRef, deviceJwtOnly, withDeviceHttp } from "../device";
import type { DeviceOperation } from "./directed";
import { type FolderServices, folderAudit, folderChanged } from "./grants";
import { hasCommittingEdit, hasLiveApply } from "./holds";
import { generationKey, generationOf } from "./leases";
import { followupId } from "./proof";
import {
  disposeResult,
  finalOutcome,
  type LockedResult,
  lockResult,
  resultGrant,
  reviewItems,
} from "./retention";

const claim = z.strictObject({ kind: z.literal("intent"), permit: FolderApplyPermit });
const digestOf = (v: unknown) => sha256Hex(canonicalJson(v));
async function record(tx: Tx, r: LockedResult, selectionId: string, action: "apply" | "applied") {
  const [found] = await tx
    .select({ digest: receipts.digest, body: receipts.outcomes })
    .from(receipts)
    .where(
      and(
        eq(receipts.preparationId, r.l.preparationId),
        eq(receipts.kind, "applied"),
        eq(receipts.operationId, followupId(selectionId, action)),
      ),
    );
  return found;
}
function current(s: FolderServices, ref: DeviceOperation, r: LockedResult) {
  const link = s.hub.folderConnection(r.l.originDeviceId),
    d = ref.device;
  return (
    d.deviceId === r.l.originDeviceId &&
    d.ownerUserId === r.l.ownerUserId &&
    d.organizationId === r.l.organizationId &&
    link?.id === ref.linkId &&
    link.current() &&
    !!link.capabilities.source
  );
}

/** Re-check the same unextended selection before each conditional transition.
 * Holding the root excludes a new generation, another batch and a bot commit.
 * The client still has to own the kernel writer lock. */
async function begin(tx: Tx, s: FolderServices, ref: DeviceOperation, request: FolderApplyIntent) {
  const { resultId, selectionId } = request;
  if (ref.operationId !== resultId) return null;
  const r = await lockResult(tx, resultId, request);
  if (!r || !current(s, ref, r) || !s.hub.folderConnection(r.l.originDeviceId)?.capabilities.source?.write)
    return null;
  const grant = await resultGrant(tx, s, ref, r);
  if (!grant || request.reviewRevision !== grant.reviewRevision || (await hasCommittingEdit(tx, r.root.id)))
    return null;
  const selected = new Set(request.itemIds);
  const eligible = grant.items
    .filter((i) => i.outcome === "pending" && selected.has(i.itemId))
    .map((i) => i.itemId);
  if (canonicalJson(eligible) !== canonicalJson(request.itemIds)) return null;
  const existing = await record(tx, r, selectionId, "apply");
  if (existing) {
    const { permit } = claim.parse(existing.body);
    if (existing.digest !== digestOf(request) || (await record(tx, r, selectionId, "applied"))) return null;
    return current(s, ref, r) &&
      Date.parse(permit.expiresAt) > Date.now() &&
      Date.parse(grant.expiresAt) > Date.now()
      ? permit
      : null;
  }
  if (await hasLiveApply(tx, r.root.id)) return null;
  const until = Math.min(Date.parse(grant.expiresAt), Date.now() + L.confirmationMs);
  if (until <= Date.now() || !current(s, ref, r)) return null;
  const permit = FolderApplyPermit.parse({ ...request, expiresAt: new Date(until).toISOString() });
  await tx.insert(receipts).values({
    ...generationKey(grant.generation),
    sessionId: r.l.sessionId,
    kind: "applied",
    operationId: followupId(selectionId, "apply"),
    digest: digestOf(request),
    outcomes: claim.parse({ kind: "intent", permit }),
  });
  await folderAudit(tx, s, "apply_authorized", r.l.folderId, r.l.originDeviceId, true, "device");
  if (!current(s, ref, r) || until <= Date.now()) throw notFound();
  return permit;
}

/** A delayed acknowledgment closes only its own immutable selection. It can
 * never renew a permit, overwrite a recorded outcome or undo a disposition. */
async function finish(tx: Tx, s: FolderServices, ref: DeviceOperation, input: FolderApplyReport) {
  const { receipt } = input,
    { selectionId, resultId } = receipt;
  if (ref.operationId !== resultId) return false;
  const r = await lockResult(tx, resultId, input);
  if (!r || !current(s, ref, r)) return false;
  const existing = await record(tx, r, selectionId, "apply");
  if (!existing) return false;
  const { permit } = claim.parse(existing.body);
  const { expiresAt: _, ...intent } = permit;
  const { receipt: __, ...scope } = input;
  if (
    existing.digest !== digestOf(intent) ||
    existing.digest !==
      digestOf({ ...scope, resultId, selectionId, itemIds: receipt.items.map((i) => i.itemId) })
  )
    return false;
  const terminal = await record(tx, r, selectionId, "applied");
  if (terminal) return terminal.digest === digestOf(input);
  const g = generationOf(r.l);
  const remaining = await reviewItems(tx, r.result);
  const settled = new Map(remaining.filter((i) => i.outcome !== "pending").map((i) => [i.itemId, i.outcome]));
  if (
    receipt.items.some(
      (i) =>
        settled.has(i.itemId) &&
        (i.outcome === "kept" || i.outcome === "applied") &&
        settled.get(i.itemId) !== i.outcome,
    )
  )
    return false;
  await tx.insert(receipts).values({
    ...generationKey(g),
    sessionId: r.l.sessionId,
    kind: "applied",
    operationId: followupId(selectionId, "applied"),
    digest: digestOf(input),
    outcomes: finalOutcome.parse({ kind: "outcome", receipt }),
  });
  await folderAudit(tx, s, "apply_receipt", g.folderId, g.originDeviceId, true, "device");
  if (r.l.disposition !== "pending" || r.result.decidedAt || r.result.purgedAt) return true;
  if (Date.parse(r.result.expiresAt) <= Date.now()) return disposeResult(tx, s, r, "expired");
  for (const i of receipt.items)
    if (i.outcome === "kept" || i.outcome === "applied") settled.set(i.itemId, i.outcome);
  if (settled.size === remaining.length) return disposeResult(tx, s, r, "applied");
  await folderChanged(tx, s, r.root);
  return true;
}

export function registerApplyRoutes(app: App, s: FolderServices) {
  const { core, permissions } = s;
  const auth = { config: { authz: "device" as const }, onRequest: deviceJwtOnly(core, permissions) };
  const path = "/runtime/local-folders/results/:id/";
  app.post(
    path + "apply",
    {
      ...auth,
      schema: { hide: true, params: IdParams, body: FolderApplyIntent, response: { 200: FolderApplyPermit } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const device = req.device as DeviceRef;
      const ref = {
        device,
        operationId: req.params.id,
        linkId: String(req.headers["x-ocw-folder-link"] ?? ""),
      };
      const permit = await withDeviceHttp(core, device, device.ownerUserId, (tx) =>
        begin(tx, s, ref, req.body),
      );
      if (!permit) throw notFound();
      return permit;
    },
  );
  app.post(
    path + "applied",
    { ...auth, schema: { hide: true, params: IdParams, body: FolderApplyReport, response: { 200: Ok } } },
    async (req) => {
      const device = req.device as DeviceRef;
      const ref = {
        device,
        operationId: req.params.id,
        linkId: String(req.headers["x-ocw-folder-link"] ?? ""),
      };
      const accepted = await withDeviceHttp(core, device, device.ownerUserId, (tx) =>
        finish(tx, s, ref, req.body),
      );
      if (!accepted) throw notFound();
      return { ok: true as const };
    },
  );
}
