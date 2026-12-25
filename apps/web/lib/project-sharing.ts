import type { PermissionMode, RuntimeId, WorkHostGrant, WorkHostGrantList } from "@ocw/contracts";
import type { HostAction } from "./work-host-queries";

/** ADR-0127: the most a standing permission given from the Share dialog lets start; Full access always asks. */
export const FOLDER_START_MODE: PermissionMode = "auto";

const ofFolder = (projectId: string, list: WorkHostGrantList): WorkHostGrant[] =>
  list.grants.filter((g) => g.scope.kind === "project" && g.scope.projectId === projectId);

/** Whether people the folder is shared with start sessions there without asking, on every installed agent. */
export function folderStart(
  projectId: string,
  list: WorkHostGrantList,
  installed: readonly RuntimeId[],
): boolean {
  const have = new Set(ofFolder(projectId, list).map((g) => g.runtime));
  return installed.length > 0 && installed.every((r) => have.has(r));
}

/** What the switch asks for: a permission for each agent still without one, or every one of this folder revoked. */
export function folderStartChanges(
  projectId: string,
  list: WorkHostGrantList,
  installed: readonly RuntimeId[],
  on: boolean,
): HostAction[] {
  const mine = ofFolder(projectId, list);
  if (!on) return mine.map((grant) => ({ kind: "revoke", grant }));
  return installed
    .filter((runtime) => !mine.some((g) => g.runtime === runtime))
    .map((runtime) => ({
      kind: "issue",
      input: {
        keyGeneration: list.keyGeneration,
        expectedRevision: 0,
        scope: { kind: "project", projectId },
        runtime,
        maxMode: FOLDER_START_MODE,
      },
    }));
}
