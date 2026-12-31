"use client";

import type { WorkSession, WorkSessionDetail } from "@ocw/contracts";
import { Activity, FileDiff, Globe, ListOrdered, Users } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { TranscriptViews } from "./event-stream";
import type { SessionAction, SessionMenu } from "./session-actions/model";
import { SessionActionRows } from "./session-actions/session-actions-menu";
import type { PanelTab } from "./session-panels";
import {
  FollowConflict,
  type SessionFollow,
  SessionFollowAction,
  type SessionRoster,
} from "./session-people";
import { SessionUsageIndicator } from "./session-usage";
import type { StreamMode } from "./stream-modes";
import { NewTerminalRows } from "./terminal/terminal-items";

const ROW =
  "flex min-h-11 min-w-0 items-center gap-2.5 rounded-lg px-3 text-left font-normal text-[14px] outline-none transition-colors hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/40 lg:min-h-9 lg:text-[13px] [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground";
const TILE = cn(ROW, "bg-muted/50");

/** What both headers know about the session: the line shows a little of it, the menu behind ⋯ all of it. */
export interface SessionHeaderProps {
  session: WorkSession;
  /** The title as shown (a rename shows at once). */
  title: string;
  /** Project, host, agent, mode, branch, owner and account. */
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
}

/**
 * The menu's open state for both surfaces. What opened from it takes the focus: closing the menu must not pull it back
 * to ⋯, behind the panel or the dialog.
 */
export function useSessionMenu(props: Pick<SessionHeaderProps, "onPanel" | "onAction">, popover = false) {
  const [open, setOpen] = useState(false);
  const more = useRef<HTMLButtonElement>(null);
  const handedOver = useRef(false);
  const leave = () => {
    handedOver.current = true;
    // The pressed row leaves with the popover. A docked panel takes the focus only from where it was when it opened, so
    // ⋯ holds it meanwhile. A sheet keeps the focus inside until what comes next takes it.
    if (popover) more.current?.focus({ preventScroll: true });
    setOpen(false);
  };
  return {
    open,
    more,
    leave,
    onOpenChange: (next: boolean) => {
      if (next) handedOver.current = false;
      setOpen(next);
    },
    finalFocus: () => (handedOver.current ? false : more.current),
    show: (tab: PanelTab) => {
      leave();
      props.onPanel(tab, more.current ?? undefined);
    },
    act: (action: SessionAction) => {
      if (action === "settle" || action === "unsettle") setOpen(false);
      else leave();
      props.onAction(action);
    },
  };
}

/**
 * Everything the header line leaves out, in one place for every width: a popover under ⋯ from 768 px, a bottom sheet on
 * a phone. A new session tool is one more `tile` here (and in `PanelTab`); the line above never grows for it.
 */
export function SessionMenuBody({
  session,
  details,
  people,
  follow,
  usage,
  panel,
  queued,
  changesCount,
  showChanges,
  hasTimeline,
  mode,
  onModeChange,
  menu,
  show,
  act,
  leave,
  share,
}: Omit<SessionHeaderProps, "title" | "onPanel" | "onAction"> & {
  show: (tab: PanelTab) => void;
  act: (action: SessionAction) => void;
  /** Closes the menu for something that takes the focus. */
  leave: () => void;
  /** Who can see the session: only a phone has it here, the wide line shows it itself. */
  share?: ReactNode;
}) {
  const watching = people.availability === "ready" ? people.viewers.length : 0;
  const tile = (tab: PanelTab, icon: ReactNode, label: string, value: string | null, testId: string) => (
    <button
      type="button"
      data-testid={testId}
      aria-expanded={panel === tab}
      onClick={() => show(tab)}
      className={cn(TILE, panel === tab && "bg-accent")}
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
  return (
    <>
      <div className="min-w-0 px-2 text-[13px]">{details}</div>
      {share}
      {hasTimeline ? <TranscriptViews mode={mode} onChange={onModeChange} className="flex w-full" /> : null}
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
        {hasTimeline ? tile("activity", <Activity aria-hidden />, "Activity", null, "open-activity") : null}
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
        {people.availability === "ready" ? (
          <SessionFollowAction follow={follow} className={cn(TILE, "justify-start")} />
        ) : null}
      </div>
      {people.availability === "ready" && follow.conflict ? <FollowConflict /> : null}
      <SessionUsageIndicator
        session={session}
        usage={usage}
        open={panel === "context"}
        onOpen={() => show("context")}
        className="bg-muted/50 px-3 lg:min-h-9"
      />
      <NewTerminalRows session={session} className={ROW} onOpen={leave} />
      <SessionActionRows menu={menu} className={ROW} onSelect={act} />
    </>
  );
}
