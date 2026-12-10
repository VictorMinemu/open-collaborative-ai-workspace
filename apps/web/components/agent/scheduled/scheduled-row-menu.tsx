"use client";

import type { ScheduledItem } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { Ellipsis, History, type LucideIcon, Pause, Pencil, Play, Trash2, X } from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { AiChatMenu, AiChatMenuItem, AiChatMenuSeparator } from "@/components/ai-chat/ai-chat-header";
import { DeleteAutomationDialog } from "@/components/automations/automation-editor-sheet";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage } from "@/lib/api";
import {
  resumedText,
  useAutomation,
  usePauseAutomation,
  useResumeAutomation,
} from "@/lib/automation-queries";
import { invalidateScheduled, isEndedError, useCancelAutomation } from "@/lib/scheduled-queries";
import { AGENT_ROW_MENU_BUTTON_CLASS } from "../agent-chat-row-menu";

/**
 * A Scheduled row's `⋯` (07.24 D-20, D-26; UI-SPEC § 7.4): a dropdown from 640 px and a bottom sheet titled with the
 * item below. Upcoming: Edit… · Run history (tasks) · Pause | Resume (repeating) · Cancel…; Done: Run history (tasks) ·
 * Delete…. Pause, Resume and Delete are the automations list's own mutations, toasts and dialog; Cancel ends the item
 * through the owner-checked route (the web never decides who may cancel, T-0724-37-E).
 */

export type ScheduledMenuItemId = "edit" | "runs" | "pause" | "resume" | "cancel" | "delete";

/** The row menu's items for an item on a tab, in order (UI-SPEC § 7.4). */
export function scheduledMenuItems(
  item: Pick<ScheduledItem, "actionKind" | "schedule" | "status" | "canCancel">,
  tab: "upcoming" | "done",
): ScheduledMenuItemId[] {
  const task = item.actionKind !== "reminder";
  if (tab === "done") return [...(task ? (["runs"] as const) : []), "delete"];
  const items: ScheduledMenuItemId[] = ["edit"];
  if (task) items.push("runs");
  if (item.schedule.kind !== "once") items.push(item.status === "active" ? "pause" : "resume");
  if (item.canCancel) items.push("cancel");
  return items;
}

const ITEM: Record<ScheduledMenuItemId, { label: string; icon: LucideIcon; separatorBefore?: boolean }> = {
  edit: { label: "Edit…", icon: Pencil },
  runs: { label: "Run history", icon: History },
  pause: { label: "Pause", icon: Pause },
  resume: { label: "Resume", icon: Play },
  cancel: { label: "Cancel…", icon: X, separatorBefore: true },
  delete: { label: "Delete…", icon: Trash2, separatorBefore: true },
};

export function ScheduledRowMenu({
  item,
  tab,
  onEdit,
  onRuns,
}: {
  item: ScheduledItem;
  tab: "upcoming" | "done";
  onEdit: () => void;
  onRuns: () => void;
}) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const pause = usePauseAutomation();
  const resume = useResumeAutomation();
  // Delete… uses the automations list's own dialog, which shows the automation it deletes.
  const detail = useAutomation(deleting ? item.id : null);
  useEffect(() => {
    if (deleting && detail.isError) {
      toast.error(errorMessage(detail.error));
      setDeleting(false);
    }
  }, [deleting, detail.isError, detail.error]);

  const select = (id: ScheduledMenuItemId) => {
    switch (id) {
      case "edit":
        return onEdit();
      case "runs":
        return onRuns();
      case "pause":
        return pause.mutate(item.id, {
          onSuccess: () => toast(`Paused “${item.name}”.`),
          onError: (err) => toast.error(errorMessage(err)),
          onSettled: () => invalidateScheduled(qc, item.id),
        });
      case "resume":
        return resume.mutate(item.id, {
          onSuccess: (a) => toast(resumedText(a)),
          onError: (err) => toast.error(errorMessage(err)),
          onSettled: () => invalidateScheduled(qc, item.id),
        });
      // After the menu has closed and returned focus to its button, so the dialog keeps the focus it moves.
      case "cancel":
        return requestAnimationFrame(() => setCancelling(true));
      case "delete":
        return requestAnimationFrame(() => setDeleting(true));
    }
  };

  const items = scheduledMenuItems(item, tab);
  return (
    <>
      <AiChatMenu
        title={item.name}
        open={open}
        onOpenChange={setOpen}
        testId="scheduled-row-menu-content"
        trigger={
          <button
            type="button"
            aria-label={`Options for ${item.name}`}
            data-testid="scheduled-row-menu"
            className={AGENT_ROW_MENU_BUTTON_CLASS}
          >
            <Ellipsis />
          </button>
        }
      >
        {items.map((id, i) => {
          const { label, icon: Icon, separatorBefore } = ITEM[id];
          return (
            <Fragment key={id}>
              {separatorBefore && i > 0 ? <AiChatMenuSeparator /> : null}
              <AiChatMenuItem
                icon={<Icon />}
                testId={`scheduled-menu-${id}`}
                variant={id === "delete" ? "destructive" : "default"}
                onSelect={() => select(id)}
              >
                {label}
              </AiChatMenuItem>
            </Fragment>
          );
        })}
      </AiChatMenu>
      <CancelScheduledDialog item={cancelling ? item : null} onClose={() => setCancelling(false)} />
      <DeleteAutomationDialog
        automation={deleting ? (detail.data ?? null) : null}
        onClose={() => setDeleting(false)}
        onDeleted={() => invalidateScheduled(qc, item.id)}
      />
    </>
  );
}

/**
 * Cancel “{name}”? (D-26; UI-SPEC § 7.4): Keep it (initial focus) or Cancel reminder / Cancel task. Success toasts
 * `Cancelled “{name}”.`; an item that had already ended meanwhile (409 `automation_ended`) just closes, the list being
 * read again shows where it went; any other failure says "Couldn't cancel it. Try again."
 */
export function CancelScheduledDialog({
  item,
  onClose,
}: {
  item: Pick<ScheduledItem, "id" | "name" | "actionKind"> | null;
  onClose: () => void;
}) {
  const cancel = useCancelAutomation();
  const keepRef = useRef<HTMLButtonElement>(null);
  // The item stays shown while the dialog animates out.
  const [shown, setShown] = useState(item);
  useEffect(() => {
    if (item) setShown(item);
  }, [item]);
  const target = item ?? shown;
  const what = target?.actionKind === "reminder" ? "reminder" : "task";
  return (
    <Dialog open={!!item} onOpenChange={(o) => !o && !cancel.isPending && onClose()}>
      <DialogContent initialFocus={keepRef} data-testid="scheduled-cancel-dialog">
        <DialogHeader>
          <DialogTitle>Cancel “{target?.name}”?</DialogTitle>
          <DialogDescription>It won't run again and moves to Done.</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            ref={keepRef}
            variant="outline"
            className="max-lg:h-11"
            disabled={cancel.isPending}
            data-testid="scheduled-cancel-keep"
            onClick={onClose}
          >
            Keep it
          </Button>
          <Button
            variant="destructive"
            className="max-lg:h-11"
            disabled={cancel.isPending}
            data-testid="scheduled-cancel-confirm"
            onClick={() =>
              target &&
              cancel.mutate(target.id, {
                onSuccess: () => {
                  toast(`Cancelled “${target.name}”.`);
                  onClose();
                },
                onError: (err) => {
                  if (isEndedError(err)) onClose();
                  else toast.error("Couldn't cancel it. Try again.");
                },
              })
            }
          >
            {cancel.isPending ? <Spinner /> : null}
            {what === "reminder" ? "Cancel reminder" : "Cancel task"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
