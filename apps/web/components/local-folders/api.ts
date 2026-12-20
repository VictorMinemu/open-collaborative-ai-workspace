import { FolderList, FolderView, intersectFolderGrants, narrowerFolderGrants } from "@ocw/contracts";
import {
  type FolderChoose,
  FolderDesktopIdentity,
  type FolderDevice,
  type FolderManage,
  type FolderOutcome,
} from "@ocw/contracts/folder-native";
import type { QueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import type { OcwDesktopApi } from "@/lib/desktop";

export type FolderScope = Pick<FolderDevice, "ownerId" | "organizationId" | "deviceId">;
type Bridge = Pick<OcwDesktopApi, "localFolderDevice" | "chooseLocalFolder" | "manageLocalFolder">;
export type Intent = FolderChoose | FolderManage;
export const folderKey = (who: FolderScope) =>
  ["localFolders", who.organizationId, who.ownerId, who.deviceId] as const;
export const folderIdentityMatches = (a: FolderScope, b: FolderScope) =>
  a.deviceId === b.deviceId && a.ownerId === b.ownerId && a.organizationId === b.organizationId;
export async function refreshFolders(qc: QueryClient, who: FolderScope) {
  const queryKey = folderKey(who);
  await qc.cancelQueries({ queryKey });
  await qc.invalidateQueries({ queryKey });
}
export async function fetchFolderAccess(who: FolderScope, desktop: Bridge | null, signal: AbortSignal) {
  const identity = await api.get(`/api/v1/local-folders/desktop/${who.deviceId}`, {
    signal,
    schema: FolderDesktopIdentity,
  });
  if (!folderIdentityMatches(who, identity)) throw Error("Access changed");
  const source = await desktop?.localFolderDevice?.().catch(() => null);
  const device = source && folderIdentityMatches(source, identity) ? source : null;
  const { folders } = await api.get("/api/v1/local-folders", { signal, schema: FolderList });
  if (signal.aborted) throw new DOMException("Cancelled", "AbortError");
  return {
    identity,
    device,
    folders: folders
      .filter((f) => f.deviceId === who.deviceId && f.grants.every((g) => g.requesterId === who.ownerId))
      .map((f) => effectiveFolder(f, device)),
  };
}

export function effectiveFolder(folder: FolderView, device: FolderDevice | null) {
  const here = device?.local.find((f) => f.folderId === folder.folderId);
  const missing = !!device && !here?.ready;
  const mismatch = !!device && folder.revision !== here?.revision;
  const pendingSync = folder.pendingSync || !!here?.pendingSync || mismatch;
  const grants = device ? intersectFolderGrants(here?.grants ?? [], folder.grants) : folder.grants;
  return {
    ...folder,
    grants,
    pendingSync,
    missing,
    localRemoval: here?.pendingSync === true,
    online: !missing && !pendingSync && folder.online && (!device || device.connected),
  };
}
export type EffectiveFolder = ReturnType<typeof effectiveFolder>;

export async function submitFolderIntent(
  identity: FolderDesktopIdentity,
  intent: Intent,
  desktop: Bridge | null,
  folder?: FolderView,
): Promise<FolderOutcome> {
  const refused = { kind: "refused", code: "denied" } as const;
  if (intent.grant && intent.grant.requesterId !== identity.ownerId) return refused;
  if (
    intent.kind === "manage" &&
    (!folder ||
      folder.deviceId !== identity.deviceId ||
      intent.revision !== folder.revision ||
      folder.folderId !== intent.folderId)
  )
    return refused;
  const existing = folder?.grants.find((g) => intent.kind === "manage" && g.agentId === intent.agentId);
  const reduction = !!existing && (!intent.grant || narrowerFolderGrants([existing], [intent.grant]));
  try {
    if (desktop) {
      // A reduction may be needed while this computer is offline. Main limits
      // it to the same window, account, device and previously verified rights.
      if (!reduction) {
        const current = await desktop.localFolderDevice?.();
        if (!current?.connected || !folderIdentityMatches(identity, current)) return refused;
      }
      if (intent.kind === "choose") return (await desktop.chooseLocalFolder?.(intent)) ?? refused;
      return (await desktop.manageLocalFolder?.(intent)) ?? refused;
    }
    if (!reduction || intent.kind !== "manage") return refused;
    const { agentId, revision, folderId } = intent;
    const saved = await api.patch(`/api/v1/local-folders/${folderId}`, {
      schema: FolderView,
      body: { agentId, revision, rights: intent.grant?.rights ?? null },
    });
    if (saved.folderId !== folderId || saved.deviceId !== identity.deviceId || saved.revision <= revision)
      return refused;
    return { kind: "saved", folderId, revision: saved.revision, pendingSync: saved.pendingSync };
  } catch {
    return { kind: "refused", code: "unavailable" };
  }
}
