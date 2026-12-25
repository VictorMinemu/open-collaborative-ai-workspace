"use client";

import type { Device, DeviceGrant, PermissionMode } from "@ocw/contracts";
import { Search, Trash2, UserPlus } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { KIND_META, KindIcon } from "@/components/organization/unit-meta";
import { UserAvatar } from "@/components/ui/avatar";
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
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { PERMISSION_MODES } from "@/components/work-zone/meta";
import { errorMessage } from "@/lib/api";
import { useDeleteDeviceGrant, usePutDeviceGrant } from "@/lib/device-queries";
import { useUnits } from "@/lib/org-queries";
import { useMembers } from "@/lib/queries";
import { useUpdateDevice } from "@/lib/workzone-queries";

/**
 * The modes an owner can cap someone at, in the order people think about them (D-05), named like every other mode
 * picker (07.22 D-11: `PERMISSION_MODES`).
 */
export const MODE_ITEMS: ReadonlyArray<{ value: PermissionMode; label: string }> = PERMISSION_MODES.map(
  ({ value, label }) => ({ value, label }),
);

/** The Share dialog's line: a new grant starts on the default mode (Ask first). */
export const SHARE_DIALOG_DESCRIPTION =
  "They start on Ask first. Raise their maximum mode from the list afterwards.";

const FULL_ACCESS_OFF = "Turn on Full access on the device first";

export function ModeSelect({
  value,
  onChange,
  fullAccessAllowed,
  disabled,
  label,
  testId,
}: {
  value: PermissionMode;
  onChange: (mode: PermissionMode) => void;
  fullAccessAllowed: boolean;
  disabled?: boolean;
  label: string;
  testId: string;
}) {
  return (
    <Select
      items={MODE_ITEMS}
      value={value}
      disabled={disabled}
      onValueChange={(v) => v && v !== value && onChange(v as PermissionMode)}
    >
      <SelectTrigger
        aria-label={label}
        data-testid={testId}
        className="h-9 w-full text-[13px] max-md:h-11 sm:w-44 md:h-8"
      />
      <SelectContent>
        {MODE_ITEMS.map((m) => {
          const off = m.value === "fullAccess" && !fullAccessAllowed;
          return (
            <SelectItem key={m.value} value={m.value} disabled={off} data-testid="mode-option">
              <span className="grid">
                <span>{m.label}</span>
                {off ? <span className="text-muted-foreground text-xs">{FULL_ACCESS_OFF}</span> : null}
              </span>
            </SelectItem>
          );
        })}
      </SelectContent>
    </Select>
  );
}

/** The people and teams something of a device is shared with, each with its maximum mode and Remove. */
export function GrantRows({
  grants,
  label,
  fullAccessAllowed,
  onMode,
  onRemove,
}: {
  grants: readonly DeviceGrant[];
  label: string;
  fullAccessAllowed: boolean;
  onMode: (grant: DeviceGrant, maxMode: PermissionMode) => void;
  onRemove: (grant: DeviceGrant) => void;
}) {
  const members = useMembers();
  const units = useUnits();
  const memberOf = (id: string) => members.data?.members.find((m) => m.userId === id);
  const unitOf = (id: string) => units.data?.units.find((u) => u.id === id);
  return (
    <ul className="grid gap-1" aria-label={label}>
      {grants.map((g) => {
        const unit = g.principalKind === "unit" ? unitOf(g.principalId) : undefined;
        const member = g.principalKind === "user" ? memberOf(g.principalId) : undefined;
        const name = g.principalName ?? (g.principalKind === "user" ? "Former member" : "Deleted unit");
        return (
          <li
            key={`${g.principalKind}:${g.principalId}`}
            className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg py-1.5"
            data-testid="grant-row"
            data-principal-id={g.principalId}
          >
            <span className="flex min-w-0 flex-1 basis-40 items-center gap-2.5">
              {g.principalKind === "user" ? (
                <UserAvatar name={name} src={member?.avatarUrl} seed={g.principalId} className="size-8" />
              ) : (
                <KindIcon kind={unit?.kind ?? "team"} size="md" />
              )}
              <span className="min-w-0">
                <span className="block truncate font-medium text-sm">{name}</span>
                <span className="block truncate text-muted-foreground text-xs">
                  {g.principalKind === "user" ? "Person" : KIND_META[unit?.kind ?? "team"].label}
                </span>
              </span>
            </span>
            <span className="flex flex-1 items-center gap-1.5 sm:flex-none">
              <ModeSelect
                value={g.maxMode}
                fullAccessAllowed={fullAccessAllowed}
                label={`Most ${name} can use`}
                testId="grant-mode"
                onChange={(maxMode) => onMode(g, maxMode)}
              />
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={`Remove ${name}`}
                className="shrink-0 text-muted-foreground hover:text-destructive max-md:size-11"
                onClick={() => onRemove(g)}
                data-testid="grant-remove"
              >
                <Trash2 />
              </Button>
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** Confirms taking someone's access away: what they run there stops. */
export function RemoveGrantDialog({
  grant,
  place,
  pending,
  onCancel,
  onConfirm,
}: {
  grant: DeviceGrant | null;
  /** The device or the folder. */
  place: string;
  pending: boolean;
  onCancel: () => void;
  onConfirm: (grant: DeviceGrant) => void;
}) {
  return (
    <Dialog open={grant !== null} onOpenChange={(o) => !o && onCancel()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Remove {grant?.principalName ?? "access"}?</DialogTitle>
          <DialogDescription>
            Their running sessions on {place} stop now, and they can no longer prompt sessions on it.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            disabled={pending}
            data-testid="confirm-remove-grant"
            onClick={() => grant && onConfirm(grant)}
          >
            {pending ? <Spinner /> : <Trash2 />} Remove
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Sharing section of a device card (owner only): everyone in the organization (the original switch) with its
 * maximum mode, and specific people and teams each with their own maximum mode (D-05, ADR-0012 §2).
 */
export function DeviceSharing({ device }: { device: Device }) {
  const update = useUpdateDevice();
  const put = usePutDeviceGrant(device.id);
  const del = useDeleteDeviceGrant(device.id);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<DeviceGrant | null>(null);
  const grants = device.grants ?? [];
  const fullAccessAllowed = device.fullAccessOptIn;
  const onError = (err: unknown) => toast.error(errorMessage(err));

  return (
    <div className="border-t" data-testid="device-sharing">
      <div className="grid gap-3 px-4 py-3">
        <div className="flex items-start justify-between gap-3">
          <span className="text-sm">
            <span className="font-medium">Everyone in the organization</span>
            <span className="block text-muted-foreground text-xs">
              Let teammates request a session on this device. You decide which projects can start
              automatically.
            </span>
          </span>
          <Switch
            checked={device.shared}
            aria-label="Share with the team"
            data-testid="share-everyone"
            onCheckedChange={(shared) => update.mutate({ id: device.id, shared }, { onError })}
          />
        </div>
        <div className="grid gap-1.5 sm:grid-cols-[auto_1fr] sm:items-center sm:gap-3">
          <ModeSelect
            value={device.shareMaxMode}
            fullAccessAllowed={fullAccessAllowed}
            label="Most anyone else can use"
            testId="share-mode"
            onChange={(shareMaxMode) => update.mutate({ id: device.id, shareMaxMode }, { onError })}
          />
          <p className="text-muted-foreground text-xs">
            Also the most other members can use when they prompt sessions on this device. Never above the
            lowest person you list.
          </p>
        </div>
      </div>

      <div className="grid gap-2 border-t px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium text-sm">Specific people and teams</span>
          <Button
            size="sm"
            variant="outline"
            onClick={() => setAdding(true)}
            data-testid="add-grant"
            className="max-md:h-11"
          >
            <UserPlus /> Add people or teams
          </Button>
        </div>
        {grants.length === 0 ? (
          <p className="text-muted-foreground text-xs">
            Set who can use this device and their maximum mode. Starting a session also requires your approval
            or a project permission.
          </p>
        ) : (
          <GrantRows
            grants={grants}
            label="People and teams this device is shared with"
            fullAccessAllowed={fullAccessAllowed}
            onMode={(g, maxMode) =>
              put.mutate({ kind: g.principalKind, principalId: g.principalId, maxMode }, { onError })
            }
            onRemove={setRemoving}
          />
        )}
        <p className="text-muted-foreground text-xs" data-testid="share-subscription-note">
          People you share with use this subscription.
        </p>
      </div>

      <AddGrantDialog
        open={adding}
        onOpenChange={setAdding}
        device={device}
        onAdd={(kind, principalId, name) =>
          put.mutate(
            { kind, principalId, maxMode: "default" },
            {
              onSuccess: () => {
                setAdding(false);
                toast.success(`Shared ${device.name} with ${name}`);
              },
              onError,
            },
          )
        }
        pending={put.isPending}
      />

      <RemoveGrantDialog
        grant={removing}
        place={device.name}
        pending={del.isPending}
        onCancel={() => setRemoving(null)}
        onConfirm={(g) =>
          del.mutate(
            { kind: g.principalKind, principalId: g.principalId },
            {
              onSuccess: () => {
                toast.success(`${g.principalName ?? "Access"} removed from ${device.name}`);
                setRemoving(null);
              },
              onError,
            },
          )
        }
      />
    </div>
  );
}

/** The search field over people and teams, shared by the device's and the folder's Share dialogs. */
export function GrantSearch({ value, onChange }: { value: string; onChange: (query: string) => void }) {
  return (
    <div className="relative">
      <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input
        type="search"
        placeholder="Search people, teams and departments"
        aria-label="Search people, teams and departments"
        data-testid="add-grant-search"
        className="h-10 pl-9"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

/** Members and units not yet listed (the owner excluded) that match the search; one click adds. */
export function GrantCandidates({
  ownerUserId,
  grants,
  query,
  onAdd,
  pending,
}: {
  ownerUserId: string;
  grants: readonly DeviceGrant[];
  query: string;
  onAdd: (kind: "user" | "unit", principalId: string, name: string) => void;
  pending: boolean;
}) {
  const members = useMembers();
  const units = useUnits();
  const listed = new Set(grants.map((g) => `${g.principalKind}:${g.principalId}`));
  const q = query.trim().toLowerCase();
  const people = (members.data?.members ?? [])
    .filter((m) => m.status === "active" && m.userId !== ownerUserId && !listed.has(`user:${m.userId}`))
    .filter((m) => !q || m.displayName.toLowerCase().includes(q) || (m.email ?? "").toLowerCase().includes(q))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
  const teams = (units.data?.units ?? [])
    .filter((u) => !listed.has(`unit:${u.id}`))
    .filter((u) => !q || u.name.toLowerCase().includes(q))
    .sort((a, b) => a.name.localeCompare(b.name));

  const option =
    "flex min-h-12 w-full items-center gap-3 rounded-lg px-2 py-2 text-left outline-none transition-colors hover:bg-accent/60 focus-visible:bg-accent/60 disabled:cursor-wait";

  return (
    <>
      {people.length === 0 && teams.length === 0 ? (
        <p className="px-2 py-10 text-center text-muted-foreground text-sm">
          {q ? `No one matches “${query.trim()}”` : "Everyone is already listed"}
        </p>
      ) : null}
      {people.length > 0 ? (
        <section className="grid gap-0.5" aria-label="People">
          <p className="px-2 font-medium text-muted-foreground text-xs">People</p>
          {people.map((m) => (
            <button
              key={m.userId}
              type="button"
              disabled={pending}
              className={option}
              data-testid="grant-option"
              data-principal-id={m.userId}
              onClick={() => onAdd("user", m.userId, m.displayName)}
            >
              <UserAvatar name={m.displayName} src={m.avatarUrl} seed={m.userId} className="size-9" />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium text-sm">{m.displayName}</span>
                {m.email ? (
                  <span className="block truncate text-muted-foreground text-xs">{m.email}</span>
                ) : null}
              </span>
            </button>
          ))}
        </section>
      ) : null}
      {teams.length > 0 ? (
        <section className="grid gap-0.5" aria-label="Teams and departments">
          <p className="px-2 font-medium text-muted-foreground text-xs">Teams and departments</p>
          {teams.map((u) => (
            <button
              key={u.id}
              type="button"
              disabled={pending}
              className={option}
              data-testid="grant-option"
              data-principal-id={u.id}
              onClick={() => onAdd("unit", u.id, u.name)}
            >
              <KindIcon kind={u.kind} size="lg" className="size-9" />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium text-sm">{u.name}</span>
                <span className="block truncate text-muted-foreground text-xs">
                  {KIND_META[u.kind].label} · {u.memberCount} member{u.memberCount === 1 ? "" : "s"}
                </span>
              </span>
            </button>
          ))}
        </section>
      ) : null}
    </>
  );
}

/** Searchable list of members and units not yet listed (the owner excluded); one click adds as Ask first. */
function AddGrantDialog({
  open,
  onOpenChange,
  device,
  onAdd,
  pending,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  device: Device;
  onAdd: (kind: "user" | "unit", principalId: string, name: string) => void;
  pending: boolean;
}) {
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (open) setQuery("");
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg" data-testid="add-grant-dialog">
        <DialogHeader>
          <DialogTitle className="break-words">Share {device.name}</DialogTitle>
          <DialogDescription>{SHARE_DIALOG_DESCRIPTION}</DialogDescription>
        </DialogHeader>
        <GrantSearch value={query} onChange={setQuery} />
        <DialogBody className="-mt-1 grid min-h-40 content-start gap-3">
          <GrantCandidates
            ownerUserId={device.ownerUserId}
            grants={device.grants ?? []}
            query={query}
            onAdd={onAdd}
            pending={pending}
          />
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
