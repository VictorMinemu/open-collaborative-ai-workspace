"use client";

import { ArrowDown, FileDiff, LockOpen, MoreHorizontal } from "lucide-react";
import { type ComponentProps, type ReactNode, useState } from "react";
import { createPortal } from "react-dom";
import { PresenceStack } from "@/components/presence/presence-stack";
import { useShell } from "@/components/shell/shell-context";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { StatusDot } from "./meta";
import { type SessionHeaderProps, SessionMenuBody, useSessionMenu } from "./session-menu";
import { VisibilityChip } from "./visibility/visibility-chip";

/**
 * The session header of a phone (below 768 px): one line in the shell's own top bar (title, where it runs or what it
 * needs, Changes and ⋯), so the conversation gets the screen and nothing floats over it. Everything the line leaves out
 * is in the sheet ⋯ opens (`SessionMenuBody`, the same as the wide header's popover).
 */
export function PhoneSessionHeader({
  place,
  status,
  audience,
  onLatest,
  ...props
}: SessionHeaderProps & {
  /** The project's name, or "Temporary folder". */
  place: string;
  /** Failed, offline, an approval or a choice: said in place of the project and the device. */
  status: ReactNode;
  audience: Pick<
    ComponentProps<typeof VisibilityChip>,
    "session" | "viewerId" | "canChange" | "checking" | "open" | "onOpenChange"
  >;
  /** Far from the end of the conversation: the way back to the latest message, in the line instead of over the text. */
  onLatest: (() => void) | undefined;
}) {
  const { session, title, people, panel, onPanel, queued, changesCount, showChanges } = props;
  const { mobileBarSlot } = useShell();
  const menu = useSessionMenu(props);
  const [chipSlot, setChipSlot] = useState<HTMLElement | null>(null);
  const watching = people.availability === "ready" ? people.viewers.length : 0;

  const bar = (
    <div data-testid="session-header" data-session-bar="" className="flex min-w-0 flex-1 items-center">
      <div className="min-w-0 flex-1 px-1">
        <h1
          className="truncate rounded-sm font-semibold text-[15px] leading-5 tracking-tight outline-none focus-visible:ring-2 focus-visible:ring-ring"
          tabIndex={-1}
          data-testid="session-title"
          title={title}
        >
          {title}
        </h1>
        <p className="flex min-w-0 items-center gap-1.5 text-[12px] text-muted-foreground leading-4">
          {status ? null : (
            <StatusDot status={session.status} className="mx-0.5 size-1.5 [&>span]:size-1.5" />
          )}
          {session.fullAccess ? (
            <span
              data-testid="full-access-badge"
              title="Commands and edits run without prompts in this session"
              className="inline-flex shrink-0 text-amber-700 dark:text-amber-300"
            >
              <LockOpen aria-hidden className="size-3.5" />
              <span className="sr-only">Full access</span>
            </span>
          ) : null}
          {status ?? (
            <span className="min-w-0 truncate">
              {place} · {session.deviceName}
            </span>
          )}
        </p>
      </div>
      {watching > 0 ? (
        <div data-testid="session-viewers" className="shrink-0 pr-1">
          <PresenceStack people={people.viewers} max={2} label={`${watching} watching now`} />
        </div>
      ) : null}
      {showChanges && changesCount > 0 ? (
        <Button
          size="sm"
          variant="ghost"
          aria-label={`Changes, ${changesCount} ${changesCount === 1 ? "file" : "files"}`}
          aria-expanded={panel === "changes"}
          aria-haspopup="dialog"
          data-testid="bar-changes"
          onClick={(event) => onPanel("changes", event.currentTarget)}
          className="h-11 min-w-11 gap-1 px-1.5 text-muted-foreground has-[>svg]:px-1.5"
        >
          <FileDiff aria-hidden />
          <span className="text-[12px] tabular-nums">{changesCount}</span>
        </Button>
      ) : null}
      {onLatest ? (
        <Button
          size="icon"
          variant="ghost"
          aria-label="Go to the latest message"
          data-testid="jump-latest"
          onClick={onLatest}
          className="size-11 text-muted-foreground"
        >
          <ArrowDown />
        </Button>
      ) : null}
      <Button
        ref={menu.more}
        size="icon"
        variant="ghost"
        aria-label="Session actions"
        aria-haspopup="dialog"
        aria-expanded={menu.open}
        onClick={() => menu.onOpenChange(true)}
        className="relative size-11"
      >
        <MoreHorizontal className="size-5" />
        {queued > 0 ? (
          <span aria-hidden className="absolute top-2.5 right-2 size-2 rounded-full bg-primary" />
        ) : null}
      </Button>
    </div>
  );

  return (
    <>
      {mobileBarSlot ? createPortal(bar, mobileBarSlot) : null}
      <VisibilityChip
        {...audience}
        entrySlot={menu.open ? chipSlot : null}
        onOpened={menu.leave}
        finalFocus={menu.more}
      />
      <Sheet open={menu.open} onOpenChange={menu.onOpenChange}>
        <SheetContent
          side="bottom"
          data-testid="session-details"
          finalFocus={menu.finalFocus}
          className="h-auto max-h-[85dvh] gap-0"
        >
          <div aria-hidden className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-muted-foreground/25" />
          <SheetTitle className="scrollbar-thin max-h-32 shrink-0 overflow-y-auto px-5 pt-3 pr-14 pb-2 text-[15px] [overflow-wrap:anywhere]">
            {title}
          </SheetTitle>
          <div className="scrollbar-thin grid min-h-0 gap-3 overflow-y-auto overscroll-contain px-3 pb-[max(1rem,env(safe-area-inset-bottom))]">
            <SessionMenuBody
              {...props}
              show={menu.show}
              act={menu.act}
              leave={menu.leave}
              share={
                session.scratch ? null : (
                  <div ref={setChipSlot} className="flex min-h-11 min-w-0 items-center px-2" />
                )
              }
            />
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}
