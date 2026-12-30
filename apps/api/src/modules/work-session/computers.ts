import {
  projectNameAnnounceable,
  WORK_PROJECT_LIMITS,
  type WorkProjectCreation,
  WorkProjectCreationRequest,
} from "@ocw/contracts";
import { type Tx, workProjectCreations } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { DeviceRef } from "../device";
import { createWorkProject, creationError, type WorkProjectCreationDeps } from "./projects-create";
import type { WorkSessionActor } from "./start";

/** What the chat's computer card (ADR-0185) needs of the Work Zone: a chosen folder as a personal project of its owner. */
export interface ComputerService {
  /**
   * Adds one existing folder of the actor's own computer as their personal project, through the one creation path
   * (ADR-0128): `folder` is the device's short-lived reference. Throws the creation's HTTP refusal.
   */
  addFolder(
    tx: Tx,
    actor: WorkSessionActor,
    input: { deviceId: string; folder: string; name: string; cardMessageId: string },
  ): Promise<WorkProjectCreation>;
  /** Runs in the requester's transaction once the device added a folder a card asked for. */
  onFolderAdded(listener: FolderAdded): void;
  /** Runs, with no user, in the transaction that settles such a creation as failed or expired. */
  onFolderFailed(listener: FolderFailed): void;
  /** One of its owner's computers is connected and ready. */
  onConnected(listener: (device: DeviceRef) => Promise<void>): void;
}

export type FolderAdded = (
  tx: Tx,
  p: { creationId: string; cardMessageId: string; userId: string; deviceId: string; projectId: string },
) => Promise<void>;

export type FolderFailed = (tx: Tx, p: { creationId: string; cardMessageId: string }) => Promise<void>;

/** A folder's own name as a project's: nothing that reads as a path, within the project's limit. */
export function projectNameOfFolder(folder: string): string {
  const name = folder
    .replace(/^[~\s]+/u, "")
    .slice(0, WORK_PROJECT_LIMITS.nameMax)
    .trim();
  return name && projectNameAnnounceable(name) ? name : "Folder";
}

export async function addFolder(
  tx: Tx,
  deps: WorkProjectCreationDeps,
  actor: WorkSessionActor,
  input: Parameters<ComputerService["addFolder"]>[2],
): Promise<WorkProjectCreation> {
  const result = await createWorkProject(
    tx,
    deps,
    actor,
    WorkProjectCreationRequest.parse({
      name: projectNameOfFolder(input.name),
      parentId: null,
      deviceId: input.deviceId,
      source: { kind: "folder", folder: input.folder },
    }),
  );
  if (!result.ok) throw creationError(result);
  await tx
    .update(workProjectCreations)
    .set({ cardMessageId: input.cardMessageId })
    .where(eq(workProjectCreations.id, result.creation.id));
  return result.creation;
}
