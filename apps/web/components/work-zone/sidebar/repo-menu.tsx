"use client";

import { MoreHorizontal, UserPlus } from "lucide-react";
import type { ReactNode } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { AssignReasonItem } from "../session-owner/assign-dialog";
import type { RepoRowModel, RepoShare } from "./model";

/** The items alone, for a menu that has others too. */
export function RepoShareItems({
  repo,
  share,
  onShare,
}: {
  repo: Pick<RepoRowModel, "name" | "sharing">;
  share: RepoShare;
  onShare: () => void;
}) {
  return share.kind === "own" ? (
    <DropdownMenuItem data-testid="repo-share" className="max-md:min-h-11" onClick={onShare}>
      <UserPlus /> Share…
      {repo.sharing ? (
        <span className="ml-auto pl-4 text-muted-foreground text-xs">{repo.sharing}</span>
      ) : null}
    </DropdownMenuItem>
  ) : (
    <AssignReasonItem text={share.reason} testId="repo-share-reason" />
  );
}

/**
 * A personal repository's menu (ADR-0127): Share, or why this folder can't be shared from here, then its place in the
 * person's own order (ADR-0177). Its row opens it too, with a right-click, Shift+F10 or a hold on touch. The API decides every grant again.
 */
export function RepoMenu({
  repo,
  share,
  arrange,
  terminal,
  open,
  onOpenChange,
}: {
  repo: Pick<RepoRowModel, "name" | "sharing">;
  share: { state: RepoShare; onShare: () => void } | null;
  /** From `useOrderItems`; null when the row cannot be moved. */
  arrange: ReactNode;
  /** "New terminal" (ADR-0203); null when it is not offered here. */
  terminal: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger
        aria-label={`Project actions for ${repo.name}`}
        data-testid="repo-actions"
        data-row-actions=""
        className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 outline-none transition-opacity hover:bg-sidebar-accent hover:text-foreground focus-visible:opacity-100 focus-visible:ring-[3px] focus-visible:ring-ring/40 group-hover/repo:opacity-100 group-has-[:focus-visible]/repo:opacity-100 data-popup-open:bg-sidebar-accent data-popup-open:text-foreground data-popup-open:opacity-100 max-md:size-11 pointer-fine:absolute pointer-fine:right-0 [@media(hover:none)]:opacity-100"
      >
        <MoreHorizontal aria-hidden className="size-4" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {terminal}
        {terminal && (share || arrange) ? <DropdownMenuSeparator /> : null}
        {share ? <RepoShareItems repo={repo} share={share.state} onShare={share.onShare} /> : null}
        {share && arrange ? <DropdownMenuSeparator /> : null}
        {arrange}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
