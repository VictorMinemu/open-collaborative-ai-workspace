"use client";

import type { WorkSession, WorkSessionDetail } from "@ocw/contracts";
import { Activity, FileDiff, Globe, ListOrdered, LockOpen, MoreHorizontal, Users } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { PresenceStack } from "@/components/presence/presence-stack";
import { useShell } from "@/components/shell/shell-context";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { TranscriptViews } from "./event-stream";
import { StatusDot } from "./meta";
import type { SessionAction, SessionMenu } from "./session-actions/model";
import { SessionActionRows } from "./session-actions/session-actions-menu";
import type { PanelTab } from "./session-panels";
import { type SessionFollow, SessionFollowAction, type SessionRoster } from "./session-people";
import { SessionUsageIndicator } from "./session-usage";
import type { StreamMode } from "./stream-modes";
import { NewTerminalRows } from "./terminal/terminal-items";
import { VisibilityChip } from "./visibility/visibility-chip";

const ROW =
  "flex min-h-11 min-w-0 items-center gap-2.5 rounded-lg px-3 text-left text-[14px] outline-none transition-colors hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/40 [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground";

/**
 * The session header of a phone (below 768 px): one line in the shell's own top bar (title, where it runs, Changes and
 * ⋯), so the conversation gets the screen. Everything the wide header shows is in the sheet ⋯ opens: the details, the
 * panels, who can see it, the transcript's view and the actions.
 */
export function PhoneSessionHeader({
  session,
  title,
  projectName,
  details,
  people,
  follow,
  usage,
  panel,
  onPanel,
  queued,
  changesCount,
  showChanges,
  hasTimeline,
  mode,
  onModeChange,
  menu,
  onAction,
  viewerId,
  canChangeVisibility,
  checkingRights,
  visibilityOpen,
  onVisibilityOpenChange,
}: {
  session: WorkSession;
  title: string;
  projectName: string;
  /** Back link, project, host, runtime, model, branch, owner and account. */
  details: ReactNode;
  people: SessionRoster;
  follow: SessionFollow;
  usage: WorkSessionDetail["sessionUsage"];
  panel: PanelTab | null;
  onPanel: (tab: PanelTab, trigger?: HTMLElement) => void;
  queued: number;
  changesCount: number;
  showChanges: boolean;
  hasTimeline: boolean;
  mode: StreamMode;
  onModeChange: (mode: StreamMode) => void;
  menu: SessionMenu;
  onAction: (action: SessionAction) => void;
  viewerId: string | null | undefined;
  canChangeVisibility: boolean;
  checkingRights: boolean;
  visibilityOpen: boolean;
  onVisibilityOpenChange: (open: boolean) => void;
}) {
  const { mobileBarSlot } = useShell();
  const [open, setOpen] = useState(false);
  const [chipSlot, setChipSlot] = useState<HTMLElement | null>(null);
  const more = useRef<HTMLButtonElement>(null);
  /** What opened from the sheet has the focus: closing the sheet must not take it back to ⋯, behind it. */
  const handedOver = useRef(false);
  const leave = () => {
    handedOver.current = true;
    setOpen(false);
  };
  const show = (tab: PanelTab) => {
    leave();
    onPanel(tab, more.current ?? undefined);
  };
  const watching = people.availability === "ready" ? people.viewers.length : 0;
  const tile = (tab: PanelTab, icon: ReactNode, label: string, value: string | null, testId: string) => (
    <button
      type="button"
      data-testid={testId}
      aria-expanded={panel === tab}
      aria-haspopup="dialog"
      onClick={() => show(tab)}
      className={cn(ROW, "bg-muted/50")}
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {value ? (
        <span
          className="shrink-0 text-[12.5px] text-muted-foreground tabular-nums"
          data-testid={tab === "queue" ? "queue-count" : undefined}
        >
          {value}
        </span>
      ) : null}
    </button>
  );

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
          <StatusDot status={session.status} className="mx-0.5 size-1.5 [&>span]:size-1.5" />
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
          <span className="min-w-0 truncate">
            {projectName} · {session.deviceName}
          </span>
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
      <Button
        ref={more}
        size="icon"
        variant="ghost"
        aria-label="Session actions"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          handedOver.current = false;
          setOpen(true);
        }}
        className="relative size-11"
      >
        <MoreHorizontal className="size-5" />
        {queued > 0 ? (
          <span aria-hidden className="absolute top-2 right-2 size-2 rounded-full bg-primary" />
        ) : null}
      </Button>
    </div>
  );

  return (
    <>
      {mobileBarSlot ? createPortal(bar, mobileBarSlot) : null}
      <VisibilityChip
        session={session}
        viewerId={viewerId}
        canChange={canChangeVisibility}
        checking={checkingRights}
        open={visibilityOpen}
        onOpenChange={onVisibilityOpenChange}
        entrySlot={open ? chipSlot : null}
        onOpened={leave}
        finalFocus={more}
      />
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent
          side="bottom"
          data-testid="session-details"
          finalFocus={() => (handedOver.current ? false : more.current)}
          className="h-auto max-h-[85dvh] gap-0"
        >
          <div aria-hidden className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-muted-foreground/25" />
          <SheetTitle className="line-clamp-2 px-5 pt-3 pr-14 pb-2 text-[15px] [overflow-wrap:anywhere]">
            {title}
          </SheetTitle>
          <div className="scrollbar-thin grid min-h-0 gap-3 overflow-y-auto overscroll-contain px-3 pb-[max(1rem,env(safe-area-inset-bottom))]">
            <div className="grid min-w-0 gap-1.5 px-2 text-[13px] text-muted-foreground">{details}</div>
            <div className="grid grid-cols-2 gap-1.5">
              {tile("queue", <ListOrdered aria-hidden />, "Queue", String(queued), "open-queue")}
              {showChanges
                ? tile(
                    "changes",
                    <FileDiff aria-hidden />,
                    "Changes",
                    changesCount > 0 ? String(changesCount) : null,
                    "open-changes",
                  )
                : null}
              {hasTimeline
                ? tile("activity", <Activity aria-hidden />, "Activity", null, "open-activity")
                : null}
              {session.browser?.status === "available"
                ? tile(
                    "browser",
                    <Globe aria-hidden />,
                    "Browser",
                    session.browser.live ? "Live" : null,
                    "open-browser",
                  )
                : null}
              {tile(
                "people",
                <Users aria-hidden />,
                "People",
                watching > 0 ? `${watching} here` : null,
                "session-people-button",
              )}
            </div>
            <SessionUsageIndicator
              session={session}
              usage={usage}
              open={panel === "context"}
              onOpen={() => show("context")}
              className="bg-muted/50 px-3 text-[13px]"
            />
            <div className="flex min-w-0 items-center justify-between gap-2 px-2">
              {session.scratch ? (
                <span />
              ) : (
                <div ref={setChipSlot} className="flex min-h-11 min-w-0 items-center" />
              )}
              {people.availability === "ready" ? <SessionFollowAction follow={follow} /> : null}
            </div>
            <TranscriptViews mode={mode} onChange={onModeChange} className="flex w-full" />
            <NewTerminalRows session={session} className={ROW} onOpen={leave} />
            <SessionActionRows
              menu={menu}
              className={ROW}
              onSelect={(action) => {
                if (action === "settle" || action === "unsettle") setOpen(false);
                else leave();
                onAction(action);
              }}
            />
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}
