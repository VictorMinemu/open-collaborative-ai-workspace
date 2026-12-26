"use client";

import { Check, Play, UserPlus } from "lucide-react";
import type { ComponentProps, ElementType } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { CreatedView } from "./model";

/** "{name} is ready": the success panel's heading and the dialog's title (UI-SPEC § 2.6). */
export const createdTitle = (name: string) => `${name} is ready`;

/**
 * The New project dialog's body once the project is ready (UI-SPEC § 2.6), from every trigger except New session:
 * "{name} is ready", «{team} / {folder}» on {where}, the note when the name was taken, then Open project and Start a
 * session (primary, focused). `Title` / `Description` let the dialog render its own accessible title and description
 * here, so the panel's heading is the dialog's name.
 */
export function CreatedPanel({
  created,
  onOpenProject,
  onShare,
  onStartSession,
  Title = "h2",
  Description = "p",
}: {
  created: CreatedView;
  /** Absent for a personal project (ADR-0106): it has no project page. */
  onOpenProject?: (() => void) | undefined;
  /** A personal project only (ADR-0127): choose who else may work in its folder. */
  onShare?: (() => void) | undefined;
  onStartSession: () => void;
  Title?: ElementType<ComponentProps<"h2">>;
  Description?: ElementType<ComponentProps<"p">>;
}) {
  return (
    <div
      data-testid="new-project-created"
      className="grid justify-items-center gap-1 px-5 pt-8 pb-6 text-center"
    >
      <div
        aria-hidden
        className="mb-3 flex size-10 items-center justify-center rounded-xl bg-success/12 text-success-text"
      >
        <Check className="size-5" />
      </div>
      <Title className="font-semibold text-lg tracking-tight">{createdTitle(created.name)}</Title>
      <Description className="max-w-full break-words text-[13px] text-muted-foreground">
        {created.existing ? `«${created.folder}»` : `«${created.team} / ${created.folder}»`} on{" "}
        {created.where}
      </Description>
      {created.suffixed ? (
        <p className="text-[12px] text-muted-foreground">
          (The name was taken, so we used {created.folder}.)
        </p>
      ) : null}
      <div
        className={cn(
          "mt-5 grid w-full gap-2 sm:flex sm:w-auto sm:justify-center",
          onOpenProject || onShare ? "grid-cols-2" : "grid-cols-1",
        )}
      >
        {onOpenProject ? (
          <Button
            type="button"
            variant="outline"
            className="max-sm:h-11"
            onClick={onOpenProject}
            data-testid="new-project-open"
          >
            Open project
          </Button>
        ) : null}
        {onShare ? (
          <Button
            type="button"
            variant="outline"
            className="max-sm:h-11"
            onClick={onShare}
            data-testid="new-project-share"
          >
            <UserPlus /> Share
          </Button>
        ) : null}
        <Button
          type="button"
          className="max-sm:h-11"
          onClick={onStartSession}
          autoFocus
          data-testid="new-project-start-session"
        >
          <Play /> Start a session
        </Button>
      </div>
    </div>
  );
}
