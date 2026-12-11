"use client";

import { type RefObject, useRef } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useClearAllNotices } from "@/lib/notice-queries";

const TOUCH = "max-lg:h-11";

/**
 * "5 notices move to Done. Snoozed notices stay snoozed." (singular "1 notice moves to Done. …"; UI-SPEC § 6.5). `more`
 * says the page holds only the first notices of a longer Open list ("50+ notices …"), so the number is never smaller
 * than what moves.
 */
export function clearAllBody(n: number, more = false): string {
  const count = more ? `${n}+ notices move` : n === 1 ? "1 notice moves" : `${n} notices move`;
  return `${count} to Done. Snoozed notices stay snoozed.`;
}

/**
 * Clear all (07.24 D-07; UI-SPEC § 6.5): "Clear all notices?" with how many open notices move to Done. Cancel has the
 * first focus; Clear all is the default (not destructive) variant because every cleared notice can be moved back from
 * Done. Pressing it closes the dialog and clears at once (`useClearAllNotices`: optimistic, its own toasts). The page
 * passes `finalFocus`: the Clear all button leaves with the rows, so focus lands on a control that stays.
 */
export function ClearAllDialog({
  open,
  onOpenChange,
  count,
  more = false,
  finalFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The open notices the page shows. */
  count: number;
  /** Whether Open has more notices than the page has loaded. */
  more?: boolean;
  finalFocus?: RefObject<HTMLElement | null>;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const clear = useClearAllNotices();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent initialFocus={cancelRef} finalFocus={finalFocus} data-testid="notices-clear-all-dialog">
        <DialogHeader>
          <DialogTitle>Clear all notices?</DialogTitle>
          <DialogDescription>{clearAllBody(count, more)}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            ref={cancelRef}
            variant="outline"
            className={TOUCH}
            data-testid="notices-clear-all-cancel"
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            className={TOUCH}
            data-testid="notices-clear-all-confirm"
            onClick={() => {
              onOpenChange(false);
              clear.mutate();
            }}
          >
            Clear all
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
