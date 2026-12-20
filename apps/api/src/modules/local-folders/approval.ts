import {
  canonicalJson,
  FolderWrite,
  FolderWriteDetail,
  FolderWriteReview,
  type LocalFolderApproval,
  localFolderApproval,
  TOOL_CALL_KIND,
} from "@ocw/contracts";
import {
  approvalRequests,
  devices,
  localFolderLeases,
  localFolderOperations,
  localFolders,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, desc, eq, gt, sql } from "drizzle-orm";
import { sha256Hex } from "../../lib/crypto";
import { folderTurn } from "../agent-channel";
import { approvedFolderAction, type FolderApprovalPort } from "../tool-approval";
import { decideFolder, type FolderServices } from "./grants";

type Services = Pick<FolderServices, "permissions" | "hub" | "core">;
type Turn = { eventId: string; agentId: string };
async function live(tx: Tx, s: Services, p: Turn, folderId: string, active: boolean) {
  const ownerId = tenantOf(tx).userId;
  if (!ownerId) return null;
  const turn = await folderTurn(tx, s.core, { ...p, ownerId, kind: active ? "write" : "review" });
  if (!turn) return null;
  const [root] = await tx
    .select({
      deviceId: localFolders.deviceId,
      revision: localFolders.revision,
      alias: localFolders.alias,
      deviceName: devices.name,
    })
    .from(localFolders)
    .innerJoin(devices, eq(devices.id, localFolders.deviceId))
    .where(eq(localFolders.id, folderId));
  if (
    !root ||
    !(await decideFolder(tx, s.permissions, {
      action: "use",
      ownerId,
      agentId: p.agentId,
      folderId,
      revision: root.revision,
      deviceId: root.deviceId,
      right: "write",
    }))
  )
    return null;
  const [lease] = await tx
    .select({
      generation: localFolderLeases.generation,
      phase: localFolderLeases.phase,
      disposition: localFolderLeases.disposition,
    })
    .from(localFolderLeases)
    .where(eq(localFolderLeases.folderId, folderId))
    .orderBy(desc(localFolderLeases.generation))
    .limit(1);
  if (
    lease &&
    (lease.phase !== "released" || lease.disposition === "pending" || lease.disposition === "waiting")
  )
    return null;
  return { ...root, ownerId, turn, generation: lease?.generation ?? 0 };
}
async function detail(tx: Tx, s: Services, a: LocalFolderApproval, online: boolean) {
  if (
    tenantOf(tx).userId !== a.requesterId ||
    tenantOf(tx).organizationId !== a.organizationId ||
    a.sha256 !== sha256Hex(a.call.text)
  )
    return null;
  const row = await live(tx, s, a, a.call.folderId, false);
  if (
    !row ||
    row.deviceId !== a.deviceId ||
    row.revision !== a.revision ||
    row.generation !== a.generation ||
    (online && !s.hub.folderConnection(row.deviceId)?.capabilities.source?.write)
  )
    return null;
  const parsed = FolderWriteDetail.safeParse({
    alias: row.alias,
    deviceName: row.deviceName,
    revision: row.revision,
    call: a.call,
    sha256: a.sha256,
  });
  return parsed.success ? parsed.data : null;
}
/** Initial turns bind their own event. A platform decision turn may only
 * ask for the complete action on the exact card that generated it. */
export async function folderProposal(tx: Tx, s: Services, turn: Turn, input: FolderWrite) {
  const parsed = FolderWrite.safeParse(input);
  if (!parsed.success) return null;
  const call = parsed.data;
  const row = await live(tx, s, turn, call.folderId, true);
  if (
    !row ||
    !s.hub.folderConnection(row.deviceId)?.confirmed(call.folderId, row.revision) ||
    !s.hub.folderConnection(row.deviceId)?.capabilities.source?.write
  )
    return null;
  const original = await approvedFolderAction(tx, row.turn);
  if (original) {
    if (canonicalJson(original.call) !== canonicalJson(call) || !(await detail(tx, s, original, true)))
      return null;
    return original;
  }
  const proposal = localFolderApproval.safeParse({
    organizationId: tenantOf(tx).organizationId,
    requesterId: row.ownerId,
    agentId: turn.agentId,
    eventId: turn.eventId,
    deviceId: row.deviceId,
    revision: row.revision,
    generation: row.generation,
    call,
    sha256: sha256Hex(call.text),
    bytes: Buffer.byteLength(call.text),
  });
  return proposal.success ? proposal.data : null;
}

/** Issue a review receipt only for the exact, independently verified daemon
 * response that the owner is receiving. Immediately drop the original text. */
export async function recordReviewedFolder(tx: Tx, s: Services, action: LocalFolderApproval, input: unknown) {
  const checked = FolderWriteReview.safeParse(input);
  if (!checked.success || !(await detail(tx, s, action, true))) return false;
  const review = checked.data;
  const { call } = action;
  if (
    review.folderId !== call.folderId ||
    review.revision !== action.revision ||
    review.path !== call.path ||
    (call.before.kind === "absent"
      ? review.before.kind !== "absent"
      : review.before.kind !== "existing" ||
        review.before.sha256 !== call.before.sha256 ||
        sha256Hex(review.before.text) !== call.before.sha256)
  )
    return false;
  const link = s.hub.folderConnection(action.deviceId);
  if (!link?.capabilities.source?.write) return false;
  const [approval] = await tx
    .select({ id: approvalRequests.id })
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.id, review.approvalId),
        eq(approvalRequests.kind, TOOL_CALL_KIND),
        eq(approvalRequests.status, "pending"),
        eq(approvalRequests.actionHash, review.actionHash),
        eq(approvalRequests.eventId, action.eventId),
        eq(approvalRequests.requestedForUserId, action.requesterId),
        eq(approvalRequests.requestedByAgentId, action.agentId),
        gt(approvalRequests.expiresAt, sql`now()`),
      ),
    )
    .for("update");
  if (!approval || !link.current()) return false;
  const [op] = await tx
    .update(localFolderOperations)
    .set({ result: { verified: true, linkId: link.id, action: sha256Hex(canonicalJson(action)) } })
    .where(
      and(
        eq(localFolderOperations.approvalId, review.approvalId),
        eq(localFolderOperations.approvalHash, review.actionHash),
        eq(localFolderOperations.originDeviceId, action.deviceId),
        eq(localFolderOperations.state, "finished"),
        eq(localFolderOperations.kind, "review"),
        eq(localFolderOperations.revision, action.revision),
        eq(localFolderOperations.eventId, action.eventId),
        gt(localFolderOperations.expiresAt, sql`now()`),
        sql`${localFolderOperations.result}=${JSON.stringify(review)}::jsonb`,
      ),
    )
    .returning({ id: localFolderOperations.id });
  return !!op;
}
export function folderApprovalPort(s: Services): FolderApprovalPort {
  return {
    async proposal(tx, active, action) {
      const expected = await folderProposal(tx, s, active, action.call);
      return !!expected && canonicalJson(expected) === canonicalJson(action);
    },
    detail: (tx, action) => detail(tx, s, action, false),
    async reviewed(tx, row, action) {
      if (
        row.requestedByAgentId !== action.agentId ||
        row.requestedForUserId !== action.requesterId ||
        row.eventId !== action.eventId ||
        !(await detail(tx, s, action, true))
      )
        return false;
      const link = s.hub.folderConnection(action.deviceId);
      if (!link?.capabilities.source?.write) return false;
      const [proof] = await tx
        .select({ id: localFolderOperations.id })
        .from(localFolderOperations)
        .where(
          and(
            eq(localFolderOperations.approvalId, row.id),
            eq(localFolderOperations.approvalHash, row.actionHash),
            eq(localFolderOperations.kind, "review"),
            eq(localFolderOperations.state, "finished"),
            eq(localFolderOperations.originDeviceId, action.deviceId),
            eq(localFolderOperations.revision, action.revision),
            eq(localFolderOperations.eventId, action.eventId),
            sql`${localFolderOperations.result}=${JSON.stringify({ verified: true, linkId: link.id, action: sha256Hex(canonicalJson(action)) })}::jsonb`,
            sql`${localFolderOperations.completedAt}>now()-interval '15 minutes'`,
          ),
        )
        .orderBy(desc(localFolderOperations.completedAt))
        .limit(1);
      return !!proof && link.current();
    },
  };
}
