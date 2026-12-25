import {
  PERMISSION_MODE_LABELS,
  type PermissionMode,
  type RuntimeId,
  type WorkHostGrant,
  type WorkHostGrantList,
} from "@ocw/contracts";
import type { HostAction } from "./work-host-queries";

/** ADR-0127: the most a standing permission given from the Share dialog lets start; Full access always asks. */
export const FOLDER_START_MODE: PermissionMode = "auto";

const ofFolder = (projectId: string, list: WorkHostGrantList): WorkHostGrant[] =>
  list.grants.filter((g) => g.scope.kind === "project" && g.scope.projectId === projectId);

/** Whether anything starts in this folder without asking its owner. Any one permission is enough to say so. */
export const folderStart = (projectId: string, list: WorkHostGrantList): boolean =>
  ofFolder(projectId, list).length > 0;

/**
 * What the owner reads under the switch: what really happens now, also with permissions given one by one in Settings
 * (another mode, or only one of the agents). `labels` are the installed agents by name.
 */
export function folderStartLine(
  projectId: string,
  list: WorkHostGrantList,
  labels: Partial<Record<RuntimeId, string>>,
): string {
  const mine = ofFolder(projectId, list);
  if (mine.length === 0) return "You approve each new session in Settings, under Devices.";
  const modes = new Set(mine.map((g) => g.maxMode));
  const [mode] = modes;
  const upTo =
    modes.size > 1 || !mode
      ? "up to the mode you set in Settings"
      : mode === "fullAccess"
        ? `${PERMISSION_MODE_LABELS.fullAccess} included`
        : `up to ${PERMISSION_MODE_LABELS[mode]}`;
  const asks = (Object.keys(labels) as RuntimeId[]).filter((r) => !mine.some((g) => g.runtime === r));
  const rest =
    asks.length > 0
      ? `${asks.map((r) => labels[r]).join(" and ")} still asks you.`
      : modes.has("fullAccess")
        ? ""
        : `${PERMISSION_MODE_LABELS.fullAccess} always asks you.`;
  return `New sessions start right away, ${upTo}. ${rest}`.trim();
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
