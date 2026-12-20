import { randomUUID } from "node:crypto";
import {
  canonicalJson,
  FolderCallClaim,
  FolderCommand,
  type FolderCommitPermit,
  type FolderOperationReply,
  type FolderOperationResult,
  type FolderPermit,
  type LocalFolderCall,
  supportsFolderCommand,
} from "@ocw/contracts";
import { deviceCommands, localFolderLeases, localFolderOperations, type Tx, tenantOf } from "@ocw/db";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { sha256Hex } from "../../lib/crypto";
import { folderTurn } from "../agent-channel";
import type { DeviceHub, DeviceRef } from "../device";
import { matchesFolderApproval } from "../tool-approval";
import { folderApprovalPort } from "./approval";
import { decideFolder, type FolderServices, folderAudit, lockFolder } from "./grants";
import { hasLiveApply } from "./holds";

export const Stored = z.strictObject({ claim: FolderCallClaim, linkId: z.uuid() });
export const FOLDER_CALL_TIMEOUT_MS = 15_000;
type Operation = typeof localFolderOperations.$inferSelect;
type Kind = Operation["kind"];
type Call = {
  kind: Kind;
  call: LocalFolderCall;
  revision: number;
  agentId: string;
  eventId: string;
  review?: FolderCallClaim["review"];
};
export async function enqueueFolderCommand(tx: Tx, hub: DeviceHub, deviceId: string, input: FolderCommand) {
  const command = FolderCommand.parse(input);
  if (
    "generation" in command &&
    (command.generation.organizationId !== tenantOf(tx).organizationId ||
      (deviceId !== command.generation.originDeviceId && deviceId !== command.generation.serviceDeviceId))
  )
    throw new Error("Unrelated folder command");
  return hub.enqueue(tx, {
    id: command.operationId,
    deviceId,
    workSessionId: null,
    kind: "folder.command",
    payload: command,
  });
}
function commandOf(c: FolderCallClaim, action: Kind) {
  return { action, folderId: c.folderId, revision: c.revision, operationId: c.operationId };
}
function permitOf(c: FolderCallClaim): FolderPermit {
  return { nonce: c.nonce, actionHash: c.actionHash, revision: c.revision };
}
export async function authorizeFolderCall(
  tx: Tx,
  s: FolderServices,
  c: FolderCallClaim,
  kind: Kind,
  linkId?: string,
) {
  const link = s.hub.folderConnection(c.deviceId);
  if (
    !link ||
    (linkId && link.id !== linkId) ||
    !link.confirmed(c.folderId, c.revision) ||
    !supportsFolderCommand(link.capabilities, commandOf(c, kind), c.deviceId, link.proxy) ||
    (kind === "read") !== (c.call.op !== "write") ||
    !!c.review !== (kind !== "read") ||
    tenantOf(tx).organizationId !== c.organizationId ||
    tenantOf(tx).userId !== c.ownerId ||
    Date.parse(c.expiresAt) <= Date.now()
  )
    return false;
  const turn = await folderTurn(tx, s.core, { ...c, kind }, true);
  if (!turn) return false;
  const root = await lockFolder(tx, c.folderId);
  if (
    !root ||
    root.revokedAt ||
    root.deviceId !== c.deviceId ||
    root.ownerUserId !== c.ownerId ||
    !(await decideFolder(tx, s.permissions, { ...c, action: "use", right: c.call.op }))
  )
    return false;
  if (kind !== "read") {
    const action = await matchesFolderApproval(tx, c, kind, turn.conversationId);
    if (!link.capabilities.source?.write || !action || !(await folderApprovalPort(s).detail(tx, action)))
      return false;
    const [lease] = await tx
      .select({ id: localFolderLeases.preparationId })
      .from(localFolderLeases)
      .where(and(eq(localFolderLeases.folderId, c.folderId), ne(localFolderLeases.phase, "released")))
      .limit(1);
    if (lease || (await hasLiveApply(tx, c.folderId))) return false;
  }
  return link.current() && Date.parse(c.expiresAt) > Date.now();
}

export async function queueFolderCall(tx: Tx, s: FolderServices, input: Call) {
  const { organizationId, userId: ownerId } = tenantOf(tx);
  const { call, kind, agentId, eventId, revision, review } = input;
  if (!ownerId || !("folderId" in call)) return null;
  const { folderId } = call;
  // Lock the active turn before the folder. Stop and consent changes use the same order.
  if (!(await folderTurn(tx, s.core, { ownerId, agentId, eventId, kind }, true))) return null;
  const root = await lockFolder(tx, folderId);
  if (!root) return null;
  const link = s.hub.folderConnection(root.deviceId);
  if (!link) return null;
  const expiresAt = new Date(Date.now() + FOLDER_CALL_TIMEOUT_MS).toISOString();
  const base = {
    operationId: randomUUID(),
    nonce: randomUUID(),
    organizationId,
    ownerId,
    deviceId: root.deviceId,
    requesterId: ownerId,
    agentId,
    eventId,
    folderId,
    revision,
    call,
    expiresAt,
    ...(review ? { review } : {}),
  };
  const claim = FolderCallClaim.safeParse({ ...base, actionHash: sha256Hex(canonicalJson(base)) });
  if (!claim.success || !(await authorizeFolderCall(tx, s, claim.data, kind, link.id))) return null;
  const [row] = await tx
    .insert(localFolderOperations)
    .values({
      id: base.operationId,
      organizationId,
      ownerUserId: ownerId,
      folderId,
      originDeviceId: root.deviceId,
      agentId,
      eventId,
      revision,
      kind,
      nonce: base.nonce,
      actionHash: claim.data.actionHash,
      approvalId: review?.approvalId,
      approvalHash: review?.actionHash,
      body: { claim: claim.data, linkId: link.id },
      expiresAt,
    })
    .onConflictDoNothing()
    .returning({ id: localFolderOperations.id });
  if (!row) return null;
  await enqueueFolderCommand(tx, s.hub, root.deviceId, commandOf(claim.data, kind));
  return row.id;
}

function validResult(c: FolderCallClaim, kind: Kind, result: FolderOperationResult) {
  const { call } = c;
  if (!("kind" in result)) {
    return (
      kind === "review" &&
      call.op === "write" &&
      c.review?.approvalId === result.approvalId &&
      c.review.actionHash === result.actionHash &&
      c.revision === result.revision &&
      c.folderId === result.folderId &&
      result.path === call.path &&
      (call.before.kind === "absent"
        ? result.before.kind === "absent"
        : result.before.kind === "existing" &&
          result.before.sha256 === call.before.sha256 &&
          sha256Hex(result.before.text) === call.before.sha256)
    );
  }
  if (result.kind === "refused") return true;
  if (kind === "review" || result.kind !== call.op) return false;
  if (call.op === "read")
    return result.kind === "read" && result.path === call.path && sha256Hex(result.text) === result.sha256;
  if (call.op === "write")
    return result.kind === "write" && result.path === call.path && sha256Hex(call.text) === result.sha256;
  if (!("target" in call)) return false;
  const prefix = call.target.kind === "root" ? "" : call.target.path + "/";
  if (result.kind === "list")
    return result.entries.every(
      (e) => e.path.startsWith(prefix) && !e.path.slice(prefix.length).includes("/"),
    );
  return result.kind === "search" && result.matches.every((m) => m.path.startsWith(prefix));
}

type Step =
  | { step: "claim"; linkId: string }
  | { step: "permit"; linkId: string; permit: FolderPermit }
  | ({ step: "result" } & FolderOperationReply);
type Outcome = FolderCallClaim | FolderCommitPermit | { ok: true };
export async function advanceFolderCall(
  tx: Tx,
  s: FolderServices,
  device: DeviceRef,
  id: string,
  p: Step,
): Promise<Outcome | null> {
  const link = s.hub.folderConnection(device.deviceId);
  if (!link || link.id !== p.linkId || !link.capabilities.source) return null;
  const where = and(
    eq(localFolderOperations.id, id),
    eq(localFolderOperations.originDeviceId, device.deviceId),
    eq(localFolderOperations.ownerUserId, device.ownerUserId),
  );
  const [snapshot] = await tx.select().from(localFolderOperations).where(where);
  if (!snapshot) return null;
  const { kind } = snapshot;
  if (
    p.step !== "claim" &&
    (p.permit.nonce !== snapshot.nonce ||
      p.permit.revision !== snapshot.revision ||
      p.permit.actionHash !== snapshot.actionHash)
  )
    return null;
  if (snapshot.state === "finished")
    return p.step === "result" && canonicalJson(snapshot.result) === canonicalJson(p.result)
      ? { ok: true }
      : null;
  const stored = Stored.safeParse(snapshot.body);
  if (!stored.success) return null;
  const { claim: c, linkId } = stored.data;
  if (
    c.operationId !== id ||
    c.deviceId !== device.deviceId ||
    device.organizationId !== c.organizationId ||
    device.ownerUserId !== c.ownerId ||
    c.actionHash !== snapshot.actionHash ||
    c.nonce !== snapshot.nonce ||
    c.agentId !== snapshot.agentId ||
    c.eventId !== snapshot.eventId ||
    c.folderId !== snapshot.folderId ||
    c.revision !== snapshot.revision
  )
    return null;
  // A commit already issued cannot be reissued. Its narrowly shaped receipt can
  // still arrive after a disconnect, expiry, Stop or revocation. No content can.
  const committed = p.step === "result" && kind === "write" && snapshot.state === "committing";
  if (!committed) {
    if (linkId !== p.linkId) return null;
    if (!(await authorizeFolderCall(tx, s, c, kind, p.linkId))) {
      await tx
        .update(localFolderOperations)
        .set({ state: "cancelled", body: null, result: null, completedAt: sql`now()` })
        .where(and(where, inArray(localFolderOperations.state, ["queued", "claimed"])));
      return null;
    }
    const [command] = await tx
      .select({ payload: deviceCommands.payload, status: deviceCommands.status })
      .from(deviceCommands)
      .where(
        and(
          eq(deviceCommands.id, id),
          eq(deviceCommands.deviceId, c.deviceId),
          eq(deviceCommands.kind, "folder.command"),
        ),
      );
    if (
      !command ||
      command.status === "failed" ||
      canonicalJson(command.payload) !== canonicalJson(commandOf(c, kind))
    )
      return null;
  }
  const [current] = await tx.select().from(localFolderOperations).where(where).for("update");
  if (!current || !link.current() || (!committed && Date.parse(c.expiresAt) <= Date.now())) return null;
  if (p.step === "claim") {
    if (current.state !== "queued") return null;
    await tx.update(localFolderOperations).set({ state: "claimed" }).where(where);
    return c;
  }
  if (p.step === "permit") {
    if (kind !== "write" || current.state !== "claimed") return null;
    await tx.update(localFolderOperations).set({ state: "committing" }).where(where);
    return {
      ...permitOf(c),
      validUntil: new Date(Math.min(Date.now() + 2000, Date.parse(c.expiresAt))).toISOString(),
    };
  }
  if (current.state === "finished")
    return canonicalJson(current.result) === canonicalJson(p.result) ? { ok: true } : null;
  if (!validResult(c, kind, p.result)) return null;
  const denied = "kind" in p.result && p.result.kind === "refused";
  if (!committed && (current.state !== "claimed" || (kind === "write" && !denied))) return null;
  await tx
    .update(localFolderOperations)
    .set({ state: "finished", body: null, result: p.result, completedAt: sql`now()` })
    .where(where);
  await folderAudit(tx, s, kind, c.folderId, device.deviceId, !denied, "device", c.agentId);
  return { ok: true };
}
