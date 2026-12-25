"use client";

import {
  type Device,
  type DeviceGrant,
  PERMISSION_MODE_LABELS,
  type PermissionMode,
  type PersonalRepo,
} from "@ocw/contracts";
import { useState } from "react";
import { toast } from "sonner";
import {
  GrantCandidates,
  GrantRows,
  GrantSearch,
  RemoveGrantDialog,
} from "@/components/settings/device-sharing";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { errorMessage } from "@/lib/api";
import { useDeleteFolderGrant, useFolderGrants, usePutFolderGrant } from "@/lib/project-grant-queries";
import { FOLDER_START_MODE, folderStart, folderStartChanges } from "@/lib/project-sharing";
import { useWorkHost } from "@/lib/work-host-queries";
import { useWorkProjects } from "@/lib/work-project-queries";
import { useDevices } from "@/lib/workzone-queries";

export const SHARE_COPY = {
  description: (device: string) =>
    `They can see this folder's files and work in it. Sessions run on ${device} with your subscriptions. This shares nothing else on it.`,
  startTitle: "Let them start without asking you",
  startOn: `New sessions start right away, up to ${PERMISSION_MODE_LABELS[FOLDER_START_MODE]}. ${PERMISSION_MODE_LABELS.fullAccess} always asks you.`,
  startOff: "You approve each new session in Settings, under Devices.",
} as const;

/**
 * "Share {folder}" (ADR-0127): who may work in one folder of the viewer's own device, each up to a mode, and whether
 * their sessions start without the owner's approval. The API decides both; the dialog only shows what it answers.
 */
export function ShareFolderDialog({ projectId, onClose }: { projectId: string | null; onClose: () => void }) {
  const index = useWorkProjects();
  const devices = useDevices();
  const repo = index.data?.personalRepos.find((r) => r.projectId === projectId);
  const device = devices.data?.find((d) => d.id === repo?.deviceId);
  return (
    <Dialog open={projectId !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-lg" data-testid="share-folder-dialog">
        {repo && device ? (
          <ShareFolder key={repo.projectId} repo={repo} device={device} onClose={onClose} />
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>Share folder</DialogTitle>
              <DialogDescription>
                {index.isFetching || devices.isFetching
                  ? "Loading the folder…"
                  : "This folder isn't available to share right now."}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" className="max-lg:h-11" onClick={onClose}>
                Close
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function ShareFolder({ repo, device, onClose }: { repo: PersonalRepo; device: Device; onClose: () => void }) {
  const list = useFolderGrants(repo.projectId);
  const put = usePutFolderGrant(repo.projectId);
  const del = useDeleteFolderGrant(repo.projectId);
  const [query, setQuery] = useState("");
  const [removing, setRemoving] = useState<DeviceGrant | null>(null);
  const grants = list.data ?? [];
  const onError = (err: unknown) => toast.error(errorMessage(err));
  const setMode = (g: DeviceGrant, maxMode: PermissionMode) =>
    put.mutate({ kind: g.principalKind, principalId: g.principalId, maxMode }, { onError });

  return (
    <>
      <DialogHeader>
        <DialogTitle className="break-words">Share {repo.name}</DialogTitle>
        <DialogDescription>{SHARE_COPY.description(device.name)}</DialogDescription>
      </DialogHeader>
      {list.data ? <GrantSearch value={query} onChange={setQuery} /> : null}
      <DialogBody className="-mt-1 grid min-h-40 content-start gap-3">
        {list.isError && !list.data ? (
          <div className="grid justify-items-center gap-3 py-8 text-center text-sm">
            <p role="alert">{errorMessage(list.error)}</p>
            <Button variant="outline" size="sm" onClick={() => void list.refetch()}>
              Try again
            </Button>
          </div>
        ) : !list.data ? (
          <Skeleton className="h-32 w-full rounded-lg" />
        ) : query.trim() || grants.length === 0 ? (
          <GrantCandidates
            ownerUserId={device.ownerUserId}
            grants={grants}
            query={query}
            pending={put.isPending}
            onAdd={(kind, principalId, name) =>
              put.mutate(
                { kind, principalId, maxMode: "default" },
                {
                  onSuccess: () => {
                    setQuery("");
                    toast.success(`Shared ${repo.name} with ${name}`);
                  },
                  onError,
                },
              )
            }
          />
        ) : (
          <GrantRows
            grants={grants}
            label="People and teams this folder is shared with"
            fullAccessAllowed={device.fullAccessOptIn}
            onMode={setMode}
            onRemove={setRemoving}
          />
        )}
      </DialogBody>
      {grants.length > 0 ? <StartWithoutAsking projectId={repo.projectId} device={device} /> : null}
      <DialogFooter>
        <Button className="max-lg:h-11" onClick={onClose}>
          Done
        </Button>
      </DialogFooter>
      <RemoveGrantDialog
        grant={removing}
        place={repo.name}
        pending={del.isPending}
        onCancel={() => setRemoving(null)}
        onConfirm={(g) =>
          del.mutate(
            { kind: g.principalKind, principalId: g.principalId },
            {
              onSuccess: () => {
                toast.success(`${g.principalName ?? "Access"} removed from ${repo.name}`);
                setRemoving(null);
              },
              onError,
            },
          )
        }
      />
    </>
  );
}

/**
 * The owner's standing consent for this folder (ADR-0085): one permission per installed agent. Hidden when the API does
 * not offer consent for this sign-in, and until it answered; then every start asks the owner.
 */
function StartWithoutAsking({ projectId, device }: { projectId: string; device: Device }) {
  const { grants, change } = useWorkHost(device);
  const [busy, setBusy] = useState(false);
  if (!grants.data) return null;
  const installed = device.runtimes.filter((r) => r.installed).map((r) => r.id);
  if (installed.length === 0) return null;
  const on = folderStart(projectId, grants.data, installed);

  async function set(next: boolean) {
    if (!grants.data) return;
    setBusy(true);
    try {
      for (const action of folderStartChanges(projectId, grants.data, installed, next))
        await change.mutateAsync(action);
    } catch {
      toast.error("Couldn't change this permission. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex items-start justify-between gap-3 border-t pt-4">
      <span className="text-sm">
        <span className="font-medium">{SHARE_COPY.startTitle}</span>
        <span className="block text-muted-foreground text-xs">
          {on ? SHARE_COPY.startOn : SHARE_COPY.startOff}
        </span>
      </span>
      <Switch
        checked={on}
        disabled={busy}
        aria-label={SHARE_COPY.startTitle}
        data-testid="folder-start-switch"
        onCheckedChange={(next) => void set(next)}
      />
    </div>
  );
}
