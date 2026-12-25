"use client";

import type { Project, ScratchBlock } from "@ocw/contracts";
import {
  Check,
  ChevronDown,
  CircleAlert,
  Folder,
  FolderClock,
  FolderGit2,
  FolderKanban,
  GitBranch,
  Lock,
  Plus,
  Search,
} from "lucide-react";
import { type KeyboardEvent, type ReactNode, useId, useState } from "react";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { groupRepos, isStartable } from "@/lib/new-session-groups";
import { ControlChip, ControlSurface, SurfaceList, SurfaceOption } from "../control-surface";
import { OnlineDot } from "../meta";
import { HIDDEN_PROJECT } from "../new-session-sections";
import { folderCallback } from "../projects/new-project/model";
import { NewProjectDialog } from "../projects/new-project-dialog";
import { sharedByText } from "../projects/project-labels";
import {
  type DeviceRef,
  deviceLabel,
  FOLDER_SEARCH_MIN,
  filterFolders,
  folderChipLabel,
  noFolderMatchText,
  scratchBlocker,
  separateCopy,
  writerBlocker,
} from "./model";

/** The chip look every New session chip shares (UI-SPEC § 1.4): 32 px, 44 px below 768, a truncating label. */
export const CHIP_CLASS = "max-md:h-11 max-w-full";
export const CHIP_LABEL_CLASS = "min-w-0 truncate max-w-[14rem] max-md:max-w-full";

/**
 * ArrowDown on a focused chip opens its surface (UI-SPEC Interaction Contract, New session keys); Enter and Space stay
 * with the button itself. On a chip whose surface is already open (focus still on the chip, e.g. right after Enter),
 * ArrowDown moves into the surface's first row (`surfaceTestId`), as a menu button does. A modified arrow is left alone,
 * and the page does not scroll.
 */
export function openOnArrowDown(isOpen: boolean, open: (next: boolean) => void, surfaceTestId?: string) {
  return (
    e: Pick<
      KeyboardEvent<HTMLElement>,
      "key" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "preventDefault"
    >,
  ) => {
    if (e.key !== "ArrowDown" || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (!isOpen) {
      e.preventDefault();
      open(true);
      return;
    }
    if (!surfaceTestId || typeof document === "undefined") return;
    const first = document.querySelector<HTMLElement>(`[data-testid="${surfaceTestId}"] [data-surface-item]`);
    if (!first) return;
    e.preventDefault();
    first.focus();
  };
}

/** The trailing marks of a chip: the error mark with why it can't start, then the chevron. */
export function ChipTail({ error }: { error?: string | null | undefined }) {
  return (
    <>
      {error ? (
        <>
          <CircleAlert aria-hidden className="size-3 shrink-0 text-destructive" />
          <span className="sr-only">, can't start: {error}</span>
        </>
      ) : null}
      <ChevronDown aria-hidden className="size-3 shrink-0" />
    </>
  );
}

const SEPARATE_COPY_HINT = "The agent works on its own copy. The folder stays as it is until you merge.";
const HIDDEN_REASON = "Ask one of its leads to add you.";

/** Folders of a team project: online first, then by device label. */
function byOnlineThenDevice(label: (p: Project) => string) {
  return (a: Project, b: Project) =>
    Number(b.deviceOnline) - Number(a.deviceOnline) ||
    label(a).localeCompare(label(b), undefined, { sensitivity: "base" });
}

function GroupHeader({ children }: { children: ReactNode }) {
  return (
    <p className="flex min-w-0 items-center gap-1.5 px-2.5 pt-2 pb-1 text-[12px] text-muted-foreground">
      {children}
    </p>
  );
}

/**
 * The Folder surface's content (UI-SPEC § 1.4): team projects by name with their team, the folders linked to a project
 * the viewer can't open (disabled, D-14), then Personal; search above 8 folders; Work in a separate copy only for a Git
 * folder; New project last when the viewer may create one. The lists are the API's (`GET /projects`): nothing is
 * filtered here for access.
 */
export function FolderSurfaceBody({
  folders,
  scratch,
  devices,
  meId,
  selectedId,
  onSelect,
  onSnapshot,
  worktree,
  onWorktreeChange,
  canCreate,
  onNewProject,
  query,
  onQueryChange,
  teamNames,
}: {
  folders: readonly Project[];
  scratch?: ScratchBlock | undefined;
  devices: readonly DeviceRef[];
  meId: string | undefined;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onSnapshot?: (() => void) | undefined;
  worktree: boolean;
  onWorktreeChange: (on: boolean) => void;
  canCreate: boolean;
  onNewProject: () => void;
  query: string;
  onQueryChange: (q: string) => void;
  /** The team or department each team project sits under, by team project id (caption of its header). */
  teamNames?: Readonly<Record<string, string>> | undefined;
}) {
  const hintId = useId();
  const label = (p: Project) => deviceLabel(p, devices, meId);
  const regular = folders.filter((p) => p.kind !== "scratch");
  const searchable = regular.length > FOLDER_SEARCH_MIN;
  const shown = searchable ? filterFolders(regular, query, label) : regular;
  const hostProblem = (p: Project) => writerBlocker(devices.find((d) => d.id === p.deviceId));
  // The single No project row must still lead to a usable server when Windows is listed first.
  const first =
    folders.find((p) => p.id === selectedId && p.kind === "scratch") ??
    folders.find((p) => p.kind === "scratch" && !hostProblem(p) && !scratchBlocker(p, scratch)) ??
    folders.find((p) => p.kind === "scratch");
  const scratchReason = first ? (hostProblem(first) ?? scratchBlocker(first, scratch)) : null;
  const groups = groupRepos(shown);
  const personal = groups.personal.flatMap((g) => g.repos);
  const selected = folders.find((p) => p.id === selectedId) ?? null;
  const copy = separateCopy(selected, worktree);

  const row = (p: Project) => {
    const hiddenRow = p.teamProjectHidden === true;
    const reason = hiddenRow ? HIDDEN_REASON : hostProblem(p);
    const Icon = hiddenRow ? Lock : p.git === false ? Folder : FolderGit2;
    const isSelected = p.id === selectedId;
    return (
      <div key={p.id} data-testid="folder-option" data-folder-id={p.id}>
        <SurfaceOption
          data-testid={hiddenRow ? "project-option-hidden" : "project-option"}
          selected={isSelected}
          disabled={!isStartable(p) || !!reason}
          onSelect={() => onSelect(p.id)}
          className="max-md:min-h-11"
          secondary={
            <span className="flex min-w-0 items-center gap-1.5">
              <OnlineDot online={p.deviceOnline} className="size-1.5" />
              <span className="min-w-0 truncate">
                {label(p)} · {p.deviceOnline ? "Online" : "Offline"}
                {p.sharedBy ? ` · ${sharedByText(p.sharedBy)}` : null}
              </span>
            </span>
          }
          reason={reason}
        >
          <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 truncate">{p.name}</span>
          {isSelected ? <Check aria-hidden className="ml-auto size-4 shrink-0 text-primary" /> : null}
        </SurfaceOption>
      </div>
    );
  };

  return (
    <div className="grid gap-0.5">
      {searchable ? (
        <div className="relative px-1 pt-1 pb-1">
          <Search
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder="Search folders"
            aria-label="Search folders"
            className="h-9 pl-8 max-md:h-11 max-md:text-base"
          />
        </div>
      ) : null}
      {searchable && shown.length === 0 ? (
        <p role="status" className="px-2.5 py-3 text-[13px] text-muted-foreground">
          {noFolderMatchText(query.trim())}
        </p>
      ) : null}

      {first && scratch && !query.trim() ? (
        <div className="mb-1 border-b pb-1">
          <SurfaceList label="Temporary folder">
            <SurfaceOption
              data-testid="folder-no-project"
              selected={first.id === selectedId}
              disabled={!!scratchReason}
              onSelect={() => onSelect(first.id)}
              className="max-md:min-h-11"
              reason={scratchReason}
              secondary={`Temporary folder on ${first.deviceName} · kept ${scratch.days} ${scratch.days === 1 ? "day" : "days"}`}
            >
              <FolderClock aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              No project
              {first.id === selectedId ? <Check aria-hidden className="ml-auto size-4 text-primary" /> : null}
            </SurfaceOption>
          </SurfaceList>
        </div>
      ) : null}
      {groups.teams.map((g) => (
        <div key={g.project.id} role="group" aria-label={g.project.name}>
          <GroupHeader>
            <FolderKanban aria-hidden className="size-3 shrink-0" />
            <span className="min-w-0 truncate font-semibold text-foreground">{g.project.name}</span>
            {teamNames?.[g.project.id] ? <span className="shrink-0">· {teamNames[g.project.id]}</span> : null}
          </GroupHeader>
          <SurfaceList label={g.project.name}>
            {[...g.repos].sort(byOnlineThenDevice(label)).map(row)}
          </SurfaceList>
        </div>
      ))}
      {groups.hidden.length > 0 ? (
        <div role="group" aria-label={HIDDEN_PROJECT}>
          <GroupHeader>
            <Lock aria-hidden className="size-3 shrink-0" />
            <span className="min-w-0 truncate">{HIDDEN_PROJECT}</span>
          </GroupHeader>
          <SurfaceList label={HIDDEN_PROJECT}>{groups.hidden.map(row)}</SurfaceList>
        </div>
      ) : null}
      {personal.length > 0 ? (
        <div role="group" aria-label="Personal">
          <GroupHeader>
            <span className="font-semibold text-foreground">Personal</span>
          </GroupHeader>
          <SurfaceList label="Personal">{personal.map(row)}</SurfaceList>
        </div>
      ) : null}

      {copy.shown ? (
        <div data-testid="separate-copy" className="mt-1 grid gap-1 border-t px-2.5 pt-2 pb-1">
          {/* biome-ignore lint/a11y/noLabelWithoutControl: the Switch renders the control inside the label */}
          <label className="flex min-h-9 cursor-pointer items-center justify-between gap-4 max-md:min-h-11">
            <span className="text-[14px]">Work in a separate copy</span>
            <Switch checked={copy.checked} onCheckedChange={onWorktreeChange} aria-describedby={hintId} />
          </label>
          <p id={hintId} className="text-[12px] text-muted-foreground leading-snug">
            {SEPARATE_COPY_HINT}
          </p>
        </div>
      ) : null}

      {onSnapshot ? (
        <div className="mt-1 border-t pt-1">
          <SurfaceOption
            action
            data-testid="folder-snapshot"
            selected={false}
            onSelect={onSnapshot}
            className="min-h-11"
          >
            <Folder aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            Local folder on a server
          </SurfaceOption>
        </div>
      ) : null}
      {canCreate ? (
        <div className="mt-1 border-t pt-1">
          <SurfaceOption
            data-testid="folder-new-project"
            action
            selected={false}
            onSelect={onNewProject}
            className="max-md:min-h-11"
          >
            <Plus aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            New project
          </SurfaceOption>
        </div>
      ) : null}
    </div>
  );
}

/**
 * The Folder chip (UI-SPEC § 1.4): the folder's label ("Spring campaign", "Customer portal / web", a personal folder's
 * name), a branch mark while it works in a separate copy, the error mark when it can't start; its surface opens below on
 * a desktop and as a bottom sheet on a phone. "New project" opens the New project dialog, whose new folder comes back chosen.
 */
export function FolderChip({
  folders,
  scratch,
  devices,
  meId,
  selectedId,
  onSelect,
  onSnapshot,
  worktree,
  onWorktreeChange,
  canCreate,
  teamNames,
  error,
  onProjectCreated,
}: {
  folders: readonly Project[];
  scratch?: ScratchBlock | undefined;
  devices: readonly DeviceRef[];
  meId: string | undefined;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onSnapshot?: (() => void) | undefined;
  worktree: boolean;
  onWorktreeChange: (on: boolean) => void;
  canCreate: boolean;
  teamNames?: Readonly<Record<string, string>> | undefined;
  /** Why the chosen folder can't start (the footer blocker), shown as the error mark. */
  error?: string | null | undefined;
  /** The folder of a project created from here ("New project"): New session chooses it (UI-SPEC § 2.6). */
  onProjectCreated?: ((folderId: string) => void) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  // Mounted on first use only: the dialog fetches the units the viewer may create in when it opens.
  const [creating, setCreating] = useState<boolean | null>(null);
  const selected = folders.find((p) => p.id === selectedId) ?? null;
  const label = selected ? folderChipLabel(selected, folders) : "Choose a folder";
  const Icon =
    selected?.kind === "scratch"
      ? FolderClock
      : selected?.teamProject
        ? FolderKanban
        : selected?.git === false
          ? Folder
          : FolderGit2;
  const copy = separateCopy(selected, worktree);

  function onOpenChange(next: boolean) {
    setOpen(next);
    if (next) setQuery("");
  }

  return (
    <>
      <ControlSurface
        title="Folder"
        testId="surface-folder"
        side="bottom"
        open={open}
        onOpenChange={onOpenChange}
        className="w-[24rem] max-w-[calc(100vw-1.5rem)]"
        trigger={
          <ControlChip
            data-testid="chip-folder"
            aria-haspopup="dialog"
            className={CHIP_CLASS}
            onKeyDown={openOnArrowDown(open, onOpenChange, "surface-folder")}
          >
            <Icon aria-hidden className="size-3.5 shrink-0" />
            <span className={CHIP_LABEL_CLASS}>
              <span className="sr-only">Folder: </span>
              {label}
            </span>
            {copy.checked ? (
              <>
                <GitBranch aria-hidden className="size-3 shrink-0" />
                <span className="sr-only">, separate copy</span>
              </>
            ) : null}
            <ChipTail error={error} />
          </ControlChip>
        }
      >
        <FolderSurfaceBody
          folders={folders}
          scratch={scratch}
          devices={devices}
          meId={meId}
          selectedId={selectedId}
          onSelect={(id) => {
            onSelect(id);
            setOpen(false);
          }}
          worktree={worktree}
          onWorktreeChange={onWorktreeChange}
          canCreate={canCreate}
          onSnapshot={
            onSnapshot
              ? () => {
                  setOpen(false);
                  onSnapshot();
                }
              : undefined
          }
          onNewProject={() => {
            setOpen(false);
            setCreating(true);
          }}
          query={query}
          onQueryChange={setQuery}
          teamNames={teamNames}
        />
      </ControlSurface>
      {canCreate && creating !== null ? (
        <NewProjectDialog
          open={creating}
          onOpenChange={(o) => setCreating(o)}
          onCreated={folderCallback(onProjectCreated)}
        />
      ) : null}
    </>
  );
}
