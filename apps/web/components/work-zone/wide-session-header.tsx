"use client";

import { ArrowLeft, FileDiff, MoreHorizontal } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { PresenceStack } from "@/components/presence/presence-stack";
import { Button, buttonVariants } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { FullAccessBadge } from "./full-access-badge";
import { type SessionHeaderProps, SessionMenuBody, useSessionMenu } from "./session-menu";

/**
 * The session header from 768 px: exactly one line, whatever the window or the open panels leave it. It keeps what a
 * person needs while working (the way back, project and title, a state that needs them, who is here, Share, the changed
 * files) and ⋯ opens the rest (`SessionMenuBody`). It measures itself, not the window: in a narrow column the project's
 * name, the words beside icons, the people and Changes leave first, so the title and the state always stay.
 */
export function WideSessionHeader({
  back,
  place,
  status,
  share,
  ...props
}: SessionHeaderProps & {
  /** The conversation a bot started the session from, when the viewer reads it. */
  back: { label: string; href: string } | null;
  /** The project, or the temporary folder. */
  place: ReactNode;
  status: ReactNode;
  share: ReactNode;
}) {
  const { session, title, people, panel, onPanel, queued, changesCount, showChanges } = props;
  const menu = useSessionMenu(props, true);
  const watching = people.availability === "ready" ? people.viewers.length : 0;
  return (
    <header className="@container min-w-0 shrink-0" data-testid="session-header" data-session-bar="">
      <div className="flex h-12 min-w-0 items-center gap-2 px-3 @3xl:gap-3 @3xl:px-5">
        {back ? (
          <Tooltip content={back.label} side="bottom">
            <Link
              href={back.href}
              data-testid="session-back"
              aria-label={back.label}
              className={cn(
                buttonVariants({ variant: "ghost", size: "icon-sm" }),
                "-ml-1.5 text-muted-foreground max-lg:size-11",
              )}
            >
              <ArrowLeft aria-hidden />
            </Link>
          </Tooltip>
        ) : null}
        <nav aria-label="Breadcrumb" className="flex min-w-0 flex-1 items-center gap-2 text-[14px]">
          <span
            className={cn(
              "flex min-w-0 shrink-0 items-center gap-1.5 text-muted-foreground",
              session.scratch ? "max-w-[45%]" : "max-w-[35%]",
            )}
          >
            {place}
          </span>
          <span aria-hidden className="text-muted-foreground/50">
            /
          </span>
          <h1
            className="min-w-0 truncate rounded-sm font-medium tracking-tight outline-none focus-visible:ring-2 focus-visible:ring-ring"
            tabIndex={-1}
            data-testid="session-title"
            title={title}
          >
            {title}
          </h1>
        </nav>
        <div className="flex shrink-0 items-center gap-1.5">
          {status}
          {session.fullAccess ? <FullAccessBadge /> : null}
          {watching > 0 ? (
            <div data-testid="session-viewers" className="@max-xl:hidden">
              <PresenceStack people={people.viewers} max={3} label={`${watching} watching now`} />
            </div>
          ) : null}
          {/* In a narrow column "Share" and the audience's icon stay; its name goes to the button's label and tooltip. */}
          <div className="empty:hidden @max-xl:[&_label+button>span]:sr-only">{share}</div>
          {showChanges && changesCount > 0 ? (
            <Tooltip content="Changes" side="bottom">
              <Button
                size="sm"
                variant="ghost"
                aria-label={`Changes, ${changesCount} ${changesCount === 1 ? "file" : "files"}`}
                aria-expanded={panel === "changes"}
                data-testid="bar-changes"
                onClick={(event) => onPanel("changes", event.currentTarget)}
                className="gap-1 px-2 text-muted-foreground aria-expanded:bg-accent aria-expanded:text-foreground max-lg:h-11 @max-xl:hidden"
              >
                <FileDiff aria-hidden />
                <span className="text-[12px] tabular-nums">{changesCount}</span>
              </Button>
            </Tooltip>
          ) : null}
          <Popover open={menu.open} onOpenChange={menu.onOpenChange}>
            <PopoverTrigger
              render={
                <Button
                  ref={menu.more}
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Session actions"
                  className="relative data-popup-open:bg-accent max-lg:size-11"
                />
              }
            >
              <MoreHorizontal />
              {queued > 0 ? (
                <span
                  aria-hidden
                  className="absolute top-1 right-1 size-2 rounded-full bg-primary ring-2 ring-background max-lg:top-2.5 max-lg:right-2.5"
                />
              ) : null}
            </PopoverTrigger>
            <PopoverContent
              align="end"
              data-testid="session-details"
              finalFocus={menu.finalFocus}
              className="flex max-h-[min(40rem,var(--available-height))] w-[22rem] max-w-[calc(100vw-1rem)] flex-col"
            >
              <PopoverTitle className="scrollbar-thin max-h-32 shrink-0 overflow-y-auto px-4 pt-3 pb-2 font-semibold text-[14px] leading-snug [overflow-wrap:anywhere]">
                {title}
              </PopoverTitle>
              <div className="scrollbar-thin grid min-h-0 gap-2.5 overflow-y-auto overscroll-contain px-2 pb-2">
                <SessionMenuBody {...props} show={menu.show} act={menu.act} leave={menu.leave} />
              </div>
            </PopoverContent>
          </Popover>
        </div>
      </div>
    </header>
  );
}
