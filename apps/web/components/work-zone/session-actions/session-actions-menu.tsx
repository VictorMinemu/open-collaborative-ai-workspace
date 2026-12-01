"use client";

import type { WorkSession } from "@ocw/contracts";
import { Archive, CircleCheckBig, type LucideIcon, PencilLine, Undo2, UserRoundCheck } from "lucide-react";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { errorMessage } from "@/lib/api";
import { useArchiveSession, useSettleSession } from "@/lib/workzone-queries";
import { AssignReasonItem, AssignSessionDialog } from "../session-owner/assign-dialog";
import { RenameSessionDialog } from "../session-owner/rename-dialog";
import { ARCHIVE_COPY, menuEntries, SETTLE_COPY, type SessionAction, type SessionMenu } from "./model";

const ICON: Record<SessionAction, LucideIcon> = {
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
}: {
  menu: SessionMenu;
  onSelect: (action: SessionAction) => void;
  /** Something the caller drew before these items (the header's Browser item, the people row's Open). */
  leading?: boolean;
}) {
  return (
    <>
      {menuEntries(menu, { leading }).map((e) => {
        // At most one separator (before Archive), so its key is fixed.
        if (e.kind === "separator") return <DropdownMenuSeparator key="separator" />;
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
    </>
  );
}

/**
 * The menu's effects for one session (D-04, D-05): Settle / Move back to active and Archive with their toasts (a
 * refusal toasts the API's message as worded), and the Rename and Assign to me dialogs. The dialogs live outside the
 * menu (closing the menu never unmounts them), mount on first use and stay mounted (their close animation), so a long
 * list of rows runs no assign preview it never needs.
 */
export function useSessionActions(
  session: Pick<WorkSession, "id" | "title" | "createdByName">,
  opts: { onArchived?: () => void; onRenamed?: (session: WorkSession) => void } = {},
): { onSelect: (action: SessionAction) => void; dialogs: ReactNode } {
  const settle = useSettleSession(session.id);
  const archive = useArchiveSession(session.id);
  const [dialog, setDialog] = useState<"assign" | "rename" | null>(null);
  const [used, setUsed] = useState<{ assign: boolean; rename: boolean }>({ assign: false, rename: false });

  const onSelect = (action: SessionAction) => {
    switch (action) {
      case "rename":
      case "assign":
        setUsed((u) => (u[action] ? u : { ...u, [action]: true }));
        setDialog(action);
        return;
      case "settle":
      case "unsettle": {
        const settled = action === "settle";
        settle.mutate(settled, {
          onSuccess: () => toast.success(settled ? SETTLE_COPY.settled : SETTLE_COPY.unsettled),
          onError: (err) => toast.error(errorMessage(err)),
        });
        return;
      }
      case "archive":
        archive.mutate(undefined, {
          onSuccess: () => {
            toast.success(ARCHIVE_COPY.done);
            opts.onArchived?.();
          },
          onError: (err) => toast.error(errorMessage(err)),
        });
        return;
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
    </>
  );
  return { onSelect, dialogs };
}
