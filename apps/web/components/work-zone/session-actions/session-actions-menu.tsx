"use client";

import type { WorkSession } from "@ocw/contracts";
import {
  Archive,
  CircleCheckBig,
  type LucideIcon,
  MessageCircleQuestionMark,
  PencilLine,
  Undo2,
  UserRoundCheck,
} from "lucide-react";
import { Fragment, type ReactNode, useState } from "react";
import { toast } from "sonner";
import { useAskMyAgent } from "@/components/chat/ask-my-agent";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { errorMessage } from "@/lib/api";
import { useSettleSession } from "@/lib/workzone-queries";
import { AssignReasonItem, AssignSessionDialog } from "../session-owner/assign-dialog";
import { RenameSessionDialog } from "../session-owner/rename-dialog";
import { ArchiveSessionDialog } from "./archive-dialog";
import { menuEntries, SETTLE_COPY, type SessionAction, type SessionMenu } from "./model";

const ICON: Record<SessionAction, LucideIcon> = {
  ask: MessageCircleQuestionMark,
  rename: PencilLine,
  assign: UserRoundCheck,
  settle: CircleCheckBig,
  unsettle: Undo2,
  archive: Archive,
};

/**
 * The shared menu's items (D-05), drawn from `menuEntries` so the header and every row show the same entries in the
 * same order. Base UI's context menu items are the Menu's, so these work inside a dropdown and a context menu alike.
 * Every item is a 44 px row below 768 px; the Assign to me reason is the quiet disabled line of 07.13.1.1 (IN-06).
 */
export function SessionMenuItems({
  menu,
  onSelect,
  leading = false,
  arrange,
}: {
  menu: SessionMenu;
  onSelect: (action: SessionAction) => void;
  /** Something the caller drew before these items (the header's Browser item, the people row's Open). */
  leading?: boolean;
  /** The sidebar's own items (Move up, Move down, Reset order; ADR-0174), before Archive. */
  arrange?: ReactNode;
}) {
  const entries = menuEntries(menu, { leading });
  const archives = entries.some((e) => e.kind === "separator");
  return (
    <>
      {entries.map((e) => {
        // At most one separator (before Archive), so its key is fixed.
        if (e.kind === "separator")
          return (
            <Fragment key="separator">
              {arrange ? <DropdownMenuSeparator /> : null}
              {arrange}
              <DropdownMenuSeparator />
            </Fragment>
          );
        if (e.kind === "reason") return <AssignReasonItem key="reason" text={e.text} testId={e.testId} />;
        const Icon = ICON[e.action];
        return (
          <DropdownMenuItem
            key={e.action}
            data-testid={e.testId}
            className="max-md:min-h-11"
            onClick={() => onSelect(e.action)}
          >
            <Icon /> {e.label}
          </DropdownMenuItem>
        );
      })}
      {arrange && !archives ? (
        <>
          {entries.length > 0 ? <DropdownMenuSeparator /> : null}
          {arrange}
        </>
      ) : null}
    </>
  );
}

/** The same entries as plain rows, for the phone's session sheet (a sheet is not a menu). */
export function SessionActionRows({
  menu,
  onSelect,
  className,
}: {
  menu: SessionMenu;
  onSelect: (action: SessionAction) => void;
  className: string;
}) {
  const entries = menuEntries(menu);
  if (entries.length === 0) return null;
  return (
    <div className="grid border-t pt-2">
      {entries.map((e) => {
        if (e.kind === "separator") return null;
        if (e.kind === "reason")
          return (
            <p
              key="reason"
              data-testid={e.testId}
              className="px-3 py-2 text-muted-foreground text-xs leading-snug"
            >
              {e.text}
            </p>
          );
        const Icon = ICON[e.action];
        return (
          <button
            key={e.action}
            type="button"
            data-testid={e.testId}
            onClick={() => onSelect(e.action)}
            className={className}
          >
            <Icon aria-hidden /> {e.label}
          </button>
        );
      })}
    </div>
  );
}

/**
 * The menu's effects for one session (D-04, D-05): Settle / Move back to active with their toasts (a refusal toasts the
 * API's message as worded), and the Rename, Assign to me and Archive dialogs (Archive asks first: review WR-05, for the
 * header and every row alike). The dialogs live outside the
 * menu (closing the menu never unmounts them), mount on first use and stay mounted (their close animation), so a long
 * list of rows runs no assign preview it never needs.
 */
export function useSessionActions(
  session: Pick<WorkSession, "id" | "title" | "createdByName"> &
    Partial<Pick<WorkSession, "createdBy" | "projectId">>,
  opts: { onArchived?: () => void; onRenamed?: (session: WorkSession) => void } = {},
): { onSelect: (action: SessionAction) => void; dialogs: ReactNode } {
  const ask = useAskMyAgent();
  const settle = useSettleSession(session.id);
  const [dialog, setDialog] = useState<"assign" | "rename" | "archive" | null>(null);
  const [used, setUsed] = useState<{ assign: boolean; rename: boolean; archive: boolean }>({
    assign: false,
    rename: false,
    archive: false,
  });

  const onSelect = (action: SessionAction) => {
    switch (action) {
      case "ask":
        ask?.({ ref: { kind: "work_session", sessionId: session.id }, label: session.title });
        return;
      case "rename":
      case "assign":
      case "archive":
        setUsed((u) => (u[action] ? u : { ...u, [action]: true }));
        setDialog(action);
        return;
      case "settle":
      case "unsettle": {
        const settled = action === "settle";
        // The row leaves its group on the press, and this menu with it: `mutate`'s own callbacks would never run.
        settle.mutateAsync(settled).then(
          () => toast.success(settled ? SETTLE_COPY.settled : SETTLE_COPY.unsettled),
          (err) => toast.error(errorMessage(err)),
        );
        return;
      }
    }
  };

  const dialogs = (
    <>
      {used.assign ? (
        <AssignSessionDialog
          session={session}
          open={dialog === "assign"}
          onOpenChange={(o) => setDialog(o ? "assign" : null)}
        />
      ) : null}
      {used.rename ? (
        <RenameSessionDialog
          session={session}
          open={dialog === "rename"}
          onOpenChange={(o) => setDialog(o ? "rename" : null)}
          {...(opts.onRenamed ? { onRenamed: opts.onRenamed } : {})}
        />
      ) : null}
      {used.archive ? (
        <ArchiveSessionDialog
          session={session}
          open={dialog === "archive"}
          onOpenChange={(o) => setDialog(o ? "archive" : null)}
          {...(opts.onArchived ? { onArchived: opts.onArchived } : {})}
        />
      ) : null}
    </>
  );
  return { onSelect, dialogs };
}
