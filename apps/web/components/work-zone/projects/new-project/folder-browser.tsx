"use client";

import type { DeviceFolder, DeviceFolderList } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Folder, FolderGit2, Search } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { isApiError } from "@/lib/api";
import { forgetDeviceFolders, useDeviceFolders } from "@/lib/work-project-creation-queries";
import { type ChosenFolder, folderListError } from "./model";

/** A level with more folders than this gets a filter. */
const FILTER_FROM = 12;

type Level = Pick<DeviceFolder, "id" | "name" | "project">;

/**
 * The folders of one of the viewer's own computers (ADR-0128): open one to look inside, then use it. It starts in the
 * home folder, which can't be a project itself. Only names cross; the computer keeps where each one is.
 */
export function FolderBrowser({
  id,
  deviceId,
  device,
  disabled,
  onChoose,
}: {
  id: string;
  deviceId: string;
  device: string;
  disabled: boolean;
  onChoose: (folder: ChosenFolder) => void;
}) {
  const qc = useQueryClient();
  const [levels, setLevels] = useState<readonly Level[]>([]);
  const current = levels.at(-1) ?? null;
  const list = useDeviceFolders(deviceId, current?.id ?? null);
  const retry = () => {
    // A reference that stopped working never works again: start over from the home folder.
    if (current && isApiError(list.error) && list.error.code === "folder_unavailable") {
      setLevels([]);
      forgetDeviceFolders(qc);
    } else void list.refetch();
  };
  return (
    <FolderLevel
      key={current?.id ?? "home"}
      id={id}
      current={current}
      parentName={levels.at(-2)?.name ?? "Home"}
      list={list.data}
      loading={list.isFetching && !list.data}
      error={list.isError && !list.isFetching ? folderListError(list.error, device) : undefined}
      disabled={disabled}
      onBack={() => setLevels((l) => l.slice(0, -1))}
      onOpen={(folder) => setLevels((l) => [...l, folder])}
      onRetry={retry}
      onChoose={onChoose}
    />
  );
}

/** One level, presentational: every state renders on its own. */
export function FolderLevel({
  id,
  current,
  parentName,
  list,
  loading,
  error,
  disabled = false,
  onBack,
  onOpen,
  onRetry,
  onChoose,
}: {
  id: string;
  /** The folder being looked into; null = the home folder. */
  current: Level | null;
  parentName: string;
  list: DeviceFolderList | undefined;
  loading: boolean;
  error: string | undefined;
  disabled?: boolean;
  onBack: () => void;
  onOpen: (folder: DeviceFolder) => void;
  onRetry: () => void;
  onChoose: (folder: ChosenFolder) => void;
}) {
  const [filter, setFilter] = useState("");
  const all = list?.folders ?? [];
  const wanted = filter.trim().toLowerCase();
  const shown = wanted ? all.filter((f) => f.name.toLowerCase().includes(wanted)) : all;
  return (
    <div data-testid="new-project-folder-browser" className="overflow-hidden rounded-lg border bg-card">
      <div className="flex min-h-11 items-center gap-1 border-b bg-muted/50 px-1.5">
        {current ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="shrink-0 max-md:size-11"
            aria-label={`Back to ${parentName}`}
            disabled={disabled}
            onClick={onBack}
            data-testid="folder-back"
          >
            <ChevronLeft />
          </Button>
        ) : null}
        <p className="min-w-0 flex-1 truncate px-1.5 font-medium text-[13px]" aria-live="polite">
          {current?.name ?? "Home"}
        </p>
      </div>
      {all.length > FILTER_FROM ? (
        <div className="relative border-b">
          <Search
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            aria-label="Filter folders"
            placeholder="Filter folders"
            autoComplete="off"
            value={filter}
            disabled={disabled}
            onChange={(e) => setFilter(e.target.value)}
            // Enter here never creates the project.
            onKeyDown={(e) => {
              if (e.key === "Enter") e.preventDefault();
            }}
            className="rounded-none border-0 bg-transparent pl-9 shadow-none max-sm:h-11 max-sm:text-base"
          />
        </div>
      ) : null}
      <div className="max-h-60 min-h-24 overflow-y-auto overscroll-contain" aria-busy={loading}>
        {loading ? (
          <div className="grid">
            <span className="sr-only">Loading folders</span>
            {[0, 1, 2].map((i) => (
              <div key={i} className="flex items-center gap-3 px-3 py-3">
                <Skeleton className="size-4 rounded-sm" />
                <Skeleton className="h-3.5 w-40" />
              </div>
            ))}
          </div>
        ) : error ? (
          <div className="grid justify-items-start gap-2 px-3 py-4">
            <p role="alert" className="text-[13px] text-destructive leading-snug">
              {error}
            </p>
            <Button type="button" variant="outline" size="sm" className="max-md:h-11" onClick={onRetry}>
              Try again
            </Button>
          </div>
        ) : shown.length === 0 ? (
          <p className="px-3 py-4 text-[13px] text-muted-foreground">
            {wanted
              ? "No folder matches."
              : current && !current.project
                ? "No folders inside. You can use this one."
                : "No folders inside."}
          </p>
        ) : (
          <ul className="divide-y">
            {shown.map((f) => {
              const Icon = f.git ? FolderGit2 : Folder;
              return (
                <li key={f.id}>
                  <button
                    type="button"
                    disabled={disabled}
                    data-testid="folder-row"
                    onClick={() => onOpen(f)}
                    className="flex w-full items-center gap-3 px-3 py-2 text-left outline-none transition-colors hover:bg-accent/50 focus-visible:bg-accent/50 focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:ring-inset disabled:opacity-60 max-md:min-h-11"
                  >
                    <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate text-sm">{f.name}</span>
                    {f.project ? (
                      <span className="shrink-0 text-muted-foreground text-xs">Already a project</span>
                    ) : f.git ? (
                      <span className="shrink-0 text-muted-foreground text-xs">Git</span>
                    ) : null}
                    <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {list?.truncated && !error ? (
          <p className="border-t px-3 py-2 text-muted-foreground text-xs">
            Only the first {all.length} folders are shown.
          </p>
        ) : null}
      </div>
      <div className="flex min-h-12 items-center justify-between gap-3 border-t px-3 py-1.5">
        <p className="min-w-0 text-muted-foreground text-xs leading-snug">
          {!current
            ? "Open the folder you want to use."
            : current.project
              ? "This folder is already a project."
              : null}
        </p>
        <Button
          id={id}
          type="button"
          size="sm"
          variant="outline"
          className="max-w-full shrink-0 max-md:h-11"
          disabled={disabled || !current || current.project || loading || !!error}
          onClick={() => (current ? onChoose({ id: current.id, name: current.name }) : undefined)}
          data-testid="folder-use"
        >
          Use this folder
        </Button>
      </div>
    </div>
  );
}
