"use client";

import { type Device, EventTypes, topic } from "@ocw/contracts";
import type { FolderDesktopIdentity, FolderOutcome } from "@ocw/contracts/folder-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, FolderLock, FolderPlus, RefreshCw, TriangleAlert } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useDesktop } from "@/lib/desktop";
import { useMe } from "@/lib/queries";
import { useRealtimeStatus, useTopic } from "@/lib/realtime";
import {
  type EffectiveFolder,
  type FolderScope,
  fetchFolderAccess,
  folderKey,
  type Intent,
  refreshFolders,
  submitFolderIntent,
} from "./api";
import { FolderRecovery } from "./folder-recovery-dialog";
import { FolderStatusCard, folderLabel } from "./folder-session-status";
import { FolderStatusProvider, useFolderStatus } from "./folder-status-provider";
import { GrantDialog, type GrantEdit, rightDetails } from "./grant-dialog";
import { sourceHeld } from "./snapshot-api";

export function FolderGuide({ native, connected }: { native: boolean; connected: boolean }) {
  return (
    <p className="text-[13px] text-muted-foreground leading-[18px]">
      {native
        ? connected
          ? "You choose what each bot can see. Sending a snapshot to a server is a separate step."
          : "Reconnect to add a folder or increase access. You can still remove permissions."
        : "Open Tandem on this computer to add a folder. You can remove permissions here."}
    </p>
  );
}
function state(folder: EffectiveFolder) {
  if (folder.localRemoval) return "Removed here. Waiting to sync.";
  if (folder.missing) return "Folder unavailable. Check its location on the original computer.";
  if (folder.pendingSync) return "Waiting for this computer to sync.";
  return folder.online ? "Connected" : "Offline";
}
type AccessProps = {
  identity: FolderDesktopIdentity;
  folder: EffectiveFolder;
  onEdit: (edit: GrantEdit) => void;
  allowIncrease: boolean;
  recovery?: boolean;
};
export function FolderAccess({ identity, folder, onEdit, allowIncrease, recovery }: AccessProps) {
  const { grants } = folder;
  const { sessions } = useFolderStatus();
  const statuses = sessions
    .filter((r) => r.folderId === folder.folderId && r.originDeviceId === identity.deviceId)
    .sort((a, b) => b.generation - a.generation);
  const latest = statuses[0];
  const busy = statuses.some(sourceHeld);
  const visible = statuses.filter((r, i) => !i || r.disposition === "pending" || sourceHeld(r));
  const add =
    !busy &&
    allowIncrease &&
    folder.online &&
    identity.agents.some((a) => !grants.some((g) => g.agentId === a.agentId));
  const Icon = folder.online ? FolderLock : TriangleAlert;
  return (
    <details className="min-w-0 rounded-lg border bg-background text-sm">
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-3 rounded-lg p-3 focus-visible:outline-ring">
        <Icon aria-hidden className="size-4 shrink-0" />
        <span className="min-w-0 flex-1">
          <span className="wrap-anywhere block font-medium">{folder.alias}</span>
          <span className="block text-[13px] text-muted-foreground">
            {identity.deviceName} · {grants.reduce((n, g) => n + g.rights.length, 0)} permissions
          </span>
          <span className="block text-[13px]" role="status">
            {latest ? folderLabel(latest) + " · " : null}
            {state(folder)}
          </span>
        </span>
        <ChevronDown aria-hidden className="size-4 shrink-0" />
      </summary>
      <div className="grid gap-3 border-t p-3">
        <p className="wrap-anywhere text-[13px] text-muted-foreground">
          Requested by {identity.ownerName} · Revision {folder.revision}
        </p>
        {visible.map((r) => (
          <FolderStatusCard key={r.preparationId} status={r} originName={identity.deviceName} />
        ))}
        {recovery ? (
          <FolderRecovery
            scope={identity}
            folderId={folder.folderId}
            revision={folder.revision}
            alias={folder.alias}
          />
        ) : null}
        {busy ? (
          <p className="text-muted-foreground">
            Wait for release before sending or editing this folder. You can still remove access.
          </p>
        ) : null}
        {!grants.length ? (
          <p>Private. No bot has access.</p>
        ) : (
          grants.map((grant) => (
            <div key={grant.agentId} className="grid gap-2">
              <div>
                <p className="wrap-anywhere font-medium">
                  {identity.agents.find((a) => a.agentId === grant.agentId)?.name ?? "Unavailable bot"}
                </p>
                <p>{grant.rights.map((r) => rightDetails[r][0]).join(", ")}</p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button className="min-h-11" variant="outline" onClick={() => onEdit({ folder, grant })}>
                  Edit access
                </Button>
                <Button
                  className="min-h-11 text-destructive"
                  variant="ghost"
                  onClick={() => onEdit({ folder, grant, revoke: true })}
                >
                  Revoke access
                </Button>
              </div>
            </div>
          ))
        )}
        {add ? (
          <Button
            className="min-h-11 justify-self-start"
            variant="outline"
            onClick={() => onEdit({ folder })}
          >
            Give a bot access
          </Button>
        ) : null}
      </div>
    </details>
  );
}
function AccessRows({ scope, online }: { scope: FolderScope; online: boolean }) {
  const { sessions, ready } = useFolderStatus();
  const desktop = useDesktop();
  const qc = useQueryClient();
  const key = folderKey(scope);
  const query = useQuery({
    queryKey: [...key, !!desktop?.localFolderDevice, online],
    queryFn: ({ signal }) => fetchFolderAccess(scope, desktop, signal),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: "always",
  });
  const [edit, setEdit] = useState<GrantEdit | null>(null);
  const [notice, setNotice] = useState("");
  const trigger = useRef<HTMLElement | null>(null);
  const live = useRef(true);
  const status = useRealtimeStatus();
  const { organizationId, ownerId, deviceId } = scope;
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    if (status === "open") void refreshFolders(qc, { ownerId, deviceId, organizationId });
  }, [status, ownerId, deviceId, organizationId, qc]);
  useTopic(
    topic("user", ownerId),
    (frame) => {
      if (frame.type === EventTypes.localFolderUpdated) void refreshFolders(qc, scope);
    },
    undefined,
    () => void refreshFolders(qc, scope),
  );
  const close = () => {
    setEdit(null);
    const button = trigger.current;
    requestAnimationFrame(() => button?.isConnected && button.focus());
  };
  const open = (selection: GrantEdit) => {
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setNotice("");
    setEdit(selection);
  };
  const refresh = () => void refreshFolders(qc, scope);
  if (query.isError)
    return (
      <div>
        <p role="alert" className="text-sm">
          Folder access is unavailable. Reconnect or review your device permissions.
        </p>
        <Button className="min-h-11" variant="outline" onClick={refresh}>
          Retry
        </Button>
      </div>
    );
  if (!query.data)
    return (
      <p role="status" className="text-sm">
        Checking folder access…
      </p>
    );
  const { identity, device, folders } = query.data;
  const native = device !== null;
  const canAdd = device?.connected === true && online;
  const save = async (intent: Intent): Promise<FolderOutcome> => {
    const folder = intent.kind === "manage" ? folders.find((f) => f.folderId === intent.folderId) : undefined;
    const local = device && !folder?.missing ? desktop : null;
    await qc.cancelQueries({ queryKey: key });
    if (!live.current) return { kind: "refused", code: "stale" };
    const result = await submitFolderIntent(identity, intent, local, folder);
    if (live.current) {
      if (result.kind === "saved") {
        setNotice(
          result.pendingSync
            ? local
              ? "Removed here. Waiting to sync."
              : "Removed on the server. Waiting for this computer to sync."
            : "Checking updated access…",
        );
        if (result.pendingSync)
          qc.setQueryData<typeof query.data>([...key, !!desktop?.localFolderDevice, online], (old) =>
            old
              ? {
                  ...old,
                  folders: old.folders.map((f) =>
                    f.folderId === result.folderId && intent.kind === "manage"
                      ? {
                          ...f,
                          online: false,
                          pendingSync: true,
                          localRemoval: !!local,
                          grants: f.grants.flatMap((g) =>
                            g.agentId === intent.agentId ? (intent.grant ? [intent.grant] : []) : [g],
                          ),
                        }
                      : f,
                  ),
                }
              : old,
          );
      }
      if (result.kind === "saved" || result.code !== "cancelled") {
        await refreshFolders(qc, scope);
        if (live.current && result.kind === "saved") setNotice("");
      }
    }
    return result;
  };
  const unchanged =
    !edit?.folder ||
    folders.some((f) => f.folderId === edit.folder?.folderId && f.revision === edit.folder.revision);
  return (
    <div className="grid min-w-0 gap-3">
      <FolderGuide native={native} connected={canAdd} />
      {notice ? (
        <p role="status" className="text-sm">
          {notice}
        </p>
      ) : null}
      {folders.map((folder) => (
        <FolderAccess
          key={folder.folderId}
          identity={identity}
          folder={folder}
          onEdit={open}
          recovery={canAdd && folder.online && !folder.pendingSync}
          allowIncrease={ready && canAdd && folder.online}
        />
      ))}
      <div className="flex flex-wrap gap-2">
        {canAdd ? (
          <Button className="min-h-11" onClick={() => open({})}>
            <FolderPlus /> Add folder
          </Button>
        ) : null}
        <Button variant="ghost" className="min-h-11" onClick={refresh} disabled={query.isFetching}>
          <RefreshCw /> Refresh
        </Button>
      </div>
      {edit && unchanged ? (
        <GrantDialog
          {...edit}
          identity={identity}
          native={native}
          allowIncrease={
            canAdd &&
            (!edit.folder ||
              (ready &&
                edit.folder.online &&
                !sessions.some(
                  (r) =>
                    r.originDeviceId === deviceId && r.folderId === edit.folder?.folderId && sourceHeld(r),
                )))
          }
          close={close}
          save={save}
        />
      ) : null}
    </div>
  );
}
export function LocalFoldersPanel({ device }: { device: Device }) {
  const me = useMe({ enabled: false }).data;
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  if (!me || me.user.id !== device.ownerUserId || device.hostKind !== "desktop") return null;
  const scope = { ownerId: me.user.id, organizationId: me.organization.id, deviceId: device.id };
  return (
    <section aria-label={`Local folders on ${device.name}`} className="grid min-w-0 gap-2 border-t p-4">
      <button
        type="button"
        aria-controls={id}
        aria-expanded={expanded}
        className="flex min-h-11 items-center gap-2 rounded-md font-medium text-sm focus-visible:outline-ring"
        onClick={() => setExpanded(!expanded)}
      >
        <FolderLock className="size-4" />
        Local folders
        <ChevronDown className="ml-auto size-4" />
      </button>
      <div id={id} hidden={!expanded}>
        {expanded ? (
          <FolderStatusProvider>
            <AccessRows key={folderKey(scope).join("/")} scope={scope} online={device.status === "online"} />
          </FolderStatusProvider>
        ) : null}
      </div>
    </section>
  );
}
