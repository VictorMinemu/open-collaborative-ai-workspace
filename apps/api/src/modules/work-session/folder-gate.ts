import { type FolderExecution, sameFolderGeneration } from "@ocw/contracts";
import { type Tx, workPrompts } from "@ocw/db";
import { and, eq, inArray, isNull, lte } from "drizzle-orm";
import { conflict, forbidden } from "../../lib/errors";
import type { FolderServices } from "../local-folders";
import type { SessionRow } from "./service";

export function folderClosed() {
  return conflict("This folder is no longer available for work. Check its return status.", "folder_closed");
}

/** A private folder cannot run unattended modes, including on replay or reconfiguration. */
export function folderModeAllowed(mode: unknown) {
  return mode === undefined || mode === "plan" || mode === "default" || mode === "acceptEdits";
}

export function requireFolderOwner(s: SessionRow, userId: string) {
  if (s.folderPreparationId && userId !== s.createdBy)
    throw forbidden("Only the person who sent this folder can control the session.", "folder_owner_only");
}

/** Called on the locked session, also by a device or a queue drain with no
 * request user. The bound session identifies the owner, never the payload. */
export async function assertFolderGeneration(
  tx: Tx,
  folders: FolderServices | undefined,
  s: SessionRow,
  actor?: string,
  expected?: FolderExecution,
) {
  if (!s.folderPreparationId) {
    if (expected) throw folderClosed();
    return undefined;
  }
  if (actor !== undefined) requireFolderOwner(s, actor);
  const grant = await folders?.execution?.(tx, s);
  if (!grant || (expected && !sameFolderGeneration(grant.generation, expected))) throw folderClosed();
  return grant.generation;
}

/** Bind a pending approval to the exact turn. With the approvals migration
 * the persisted prompt id must match as well. A detached request never
 * becomes valid merely because its session has another running turn. */
export async function folderApprovalPrompt(tx: Tx, s: SessionRow, approval: { createdAt: string }) {
  const [prompt] = await tx
    .select({ id: workPrompts.id })
    .from(workPrompts)
    .where(
      and(
        eq(workPrompts.workSessionId, s.id),
        eq(workPrompts.authorUserId, s.createdBy),
        isNull(workPrompts.authorAgentId),
        isNull(workPrompts.steeredInto),
        inArray(workPrompts.status, ["dispatched", "running"]),
        lte(workPrompts.dispatchedAt, approval.createdAt),
      ),
    )
    .limit(1);
  if (!prompt || ("promptId" in approval && approval.promptId !== prompt.id)) return null;
  return prompt.id;
}
