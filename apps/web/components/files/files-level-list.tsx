"use client";

import { ChevronLeft, ChevronRight, Folder, RotateCcw } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import type { FilesLevel, FilesNode } from "@/lib/files-tree";
import { cn } from "@/lib/utils";
import { filesNodeIcon } from "./files-tree";

/**
 * One phone level of the Files page (Phase 07.25, D-04, UI-SPEC § 2.4): the band (back, the level's icon tile and its
 * `<h1>`) and a `<ul aria-label="{level}">` of row buttons, one level per screen. Back names its target ("All chats"
 * on level 0, "Back to {parent}" deeper); the page routes it and never uses `history.back()`. Status rows are plain
 * text (a failed root keeps Try again); Show 50 more is a button.
 */

const FOLDERISH: ReadonlySet<FilesNode["kind"]> = new Set(["root", "group", "scope", "folder"]);

export interface FilesLevelListProps {
  level: FilesLevel;
  /** A row: a file opens, a root, group, scope or folder opens its level, Show 50 more and Try again run. */
  onOpen: (node: FilesNode) => void;
  /** `level.backId`: `null` leaves to All chats. */
  onBack: (backId: string | null) => void;
  /** A file row's 44 × 44 ⋯ menu. */
  renderMenu?: (node: FilesNode, menu: { open: boolean; onOpenChange: (open: boolean) => void }) => ReactNode;
  /** Draws the level's band (the page may draw its own). */
  band?: boolean;
  /** Content between the band and the rows (the asleep sandbox panel). */
  children?: ReactNode;
}

export function FilesLevelList({
  level,
  onOpen,
  onBack,
  renderMenu,
  band = true,
  children,
}: FilesLevelListProps) {
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const LevelIcon = level.node ? filesNodeIcon(level.node) : Folder;
  return (
    <div data-testid="files-level" data-level={level.node?.id ?? "home"} className="flex min-h-0 flex-col">
      {band ? (
        <div className="flex h-14 shrink-0 items-center gap-2 border-b px-2">
          <Button
            variant="ghost"
            size="icon"
            className="size-11"
            aria-label={level.backLabel}
            onClick={() => onBack(level.backId)}
          >
            <ChevronLeft />
          </Button>
          <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted">
            <LevelIcon className="size-4 text-muted-foreground" />
          </span>
          <h1 className="min-w-0 flex-1 truncate font-semibold text-base">{level.title}</h1>
          {level.node?.badge ? (
            <Badge
              aria-hidden
              variant={level.node.badge.tone === "warning" ? "warning" : "outline"}
              className="mr-2 font-normal"
            >
              {level.node.badge.text}
            </Badge>
          ) : null}
        </div>
      ) : null}
      {children}
      <ul aria-label={level.title} className="grid">
        {level.rows.map((node) => (
          <li key={node.id} className="flex items-center">
            {node.kind === "status" ? (
              <StatusRow node={node} onRetry={() => onOpen(node)} />
            ) : (
              <>
                <LevelRow node={node} onOpen={() => onOpen(node)} />
                {(node.kind === "file" || (node.kind === "folder" && node.root === "saved")) && renderMenu ? (
                  <span className="flex shrink-0 items-center pr-2 [&_button]:size-11">
                    {renderMenu(node, {
                      open: menuFor === node.id,
                      onOpenChange: (open) => setMenuFor(open ? node.id : null),
                    })}
                  </span>
                ) : null}
              </>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function LevelRow({ node, onOpen }: { node: FilesNode; onOpen: () => void }) {
  const Icon = filesNodeIcon(node);
  const folderish = FOLDERISH.has(node.kind);
  if (node.kind === "more") {
    return (
      <button
        type="button"
        data-testid="files-level-row"
        data-kind="more"
        onClick={onOpen}
        className="flex min-h-14 flex-1 items-center px-4 text-left font-medium text-primary-text text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:ring-inset"
      >
        {node.label}
      </button>
    );
  }
  return (
    <button
      type="button"
      data-testid="files-level-row"
      data-root={node.root}
      data-kind={node.kind}
      data-ref={node.ref}
      // Files and folders read their full name, size or chat; headings read their visible words.
      aria-label={node.kind === "file" || node.kind === "folder" ? node.accessibleName : undefined}
      onClick={onOpen}
      className="flex min-h-14 min-w-0 flex-1 items-center gap-3 px-4 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:ring-inset active:bg-muted/60"
    >
      <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted">
        <Icon className="size-4 text-muted-foreground" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className={cn("truncate font-medium text-sm", node.hidden && "text-muted-foreground")}>
          {node.label}
          {node.cardRef && node.root !== "skill-card" ? (
            <span className="text-muted-foreground">.card</span>
          ) : null}
        </span>
        {node.detail ? <span className="truncate text-muted-foreground text-xs">{node.detail}</span> : null}
      </span>
      {/* A file's trailing badge (07.26 D-17: Imported), as on the desktop tree row; its words are in the label. */}
      {node.kind === "file" && node.badge ? (
        <Badge
          aria-hidden
          data-testid={node.badge.testId}
          variant={node.badge.tone === "warning" ? "warning" : "outline"}
          className="shrink-0 font-normal"
        >
          {node.badge.text}
        </Badge>
      ) : null}
      {folderish ? <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" /> : null}
    </button>
  );
}

function StatusRow({ node, onRetry }: { node: FilesNode; onRetry: () => void }) {
  if (node.tone === "loading") {
    return (
      <span role="status" aria-label={node.label} className="flex min-h-14 flex-1 items-center px-4">
        <Skeleton className="h-3 w-40 motion-reduce:animate-none" />
      </span>
    );
  }
  return (
    <div
      className={cn(
        "flex min-h-14 flex-1 items-center gap-2 px-4 text-muted-foreground text-xs",
        node.tone === "error" && "mx-4 my-2 rounded-md border border-dashed",
      )}
    >
      {node.tone === "progress" ? <Spinner className="size-3 motion-reduce:animate-none" /> : null}
      <span className="min-w-0 flex-1">{node.label}</span>
      {node.retry ? (
        <Button variant="ghost" size="sm" className="h-11" onClick={onRetry}>
          <RotateCcw />
          Try again
        </Button>
      ) : null}
    </div>
  );
}
