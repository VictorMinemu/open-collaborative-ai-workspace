"use client";

import type { ConnectLanguage, DeviceFolder, DeviceFolderList } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Folder, FolderGit2, Search } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { isApiError } from "@/lib/api";
import { forgetDeviceFolders, useDeviceFolders } from "@/lib/work-project-creation-queries";
import { FOLDER_TEXT } from "./folder-text";
import type { ChosenFolder } from "./model";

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
  language = "en",
  onChoose,
}: {
  id: string;
  deviceId: string;
  device: string;
  disabled: boolean;
  language?: ConnectLanguage;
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
      parentName={levels.at(-2)?.name ?? FOLDER_TEXT[language].home}
      list={list.data}
      loading={list.isFetching && !list.data}
      error={list.isError && !list.isFetching ? FOLDER_TEXT[language].error(list.error, device) : undefined}
      disabled={disabled}
      language={language}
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
  language = "en",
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
  language?: ConnectLanguage;
  onBack: () => void;
  onOpen: (folder: DeviceFolder) => void;
  onRetry: () => void;
  onChoose: (folder: ChosenFolder) => void;
}) {
  const text = FOLDER_TEXT[language];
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
            aria-label={text.back(parentName)}
            disabled={disabled}
            onClick={onBack}
            data-testid="folder-back"
          >
            <ChevronLeft />
          </Button>
        ) : null}
        <p className="min-w-0 flex-1 truncate px-1.5 font-medium text-[13px]" aria-live="polite">
          {current?.name ?? text.home}
        </p>
      </div>
      {all.length > FILTER_FROM ? (
        <div className="relative border-b">
          <Search
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            aria-label={text.filter}
            placeholder={text.filter}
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
            <span className="sr-only">{text.loading}</span>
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
              {text.retry}
            </Button>
          </div>
        ) : shown.length === 0 ? (
          <p className="px-3 py-4 text-[13px] text-muted-foreground">
            {wanted ? text.noMatch : current && !current.project ? text.emptyUsable : text.empty}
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
                      <span className="shrink-0 text-muted-foreground text-xs">{text.project}</span>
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
          <p className="border-t px-3 py-2 text-muted-foreground text-xs">{text.truncated(all.length)}</p>
        ) : null}
      </div>
      <div className="flex min-h-12 items-center justify-between gap-3 border-t px-3 py-1.5">
        <p className="min-w-0 text-muted-foreground text-xs leading-snug">
          {!current ? text.open : current.project ? text.isProject : null}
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
          {text.use}
        </Button>
      </div>
    </div>
  );
}
