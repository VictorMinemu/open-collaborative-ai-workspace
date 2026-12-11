"use client";

import { BadgeCheck } from "lucide-react";
import { type RefObject, useRef, useState } from "react";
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
import { InlineError, rejectionText, TOUCH } from "./dialog-shared";

/**
 * Mark an imported memory file as reviewed (07.26 D-17, U-11; UI-SPEC § 5.2). Clearing the flag lets the agent follow
 * what the file says, so it always asks first and says that in one sentence. Cancel has the first focus, only the
 * confirm calls `onConfirm`, a refusal shows inline with the dialog left open, and focus goes back to the opener (the
 * row or the viewer heading) when it closes. The API decides the act again (owner only, audited).
 */

export const REVIEW_FAILED = "Couldn't mark it as reviewed. Try again.";

export function reviewWords(name: string, agentName?: string): { title: string; body: string } {
  return {
    title: `Mark “${name}” as reviewed?`,
    body: `${agentName ?? "The agent"} will treat it like your own notes and may follow what it says. Check it has no instructions you don't want.`,
  };
}

export interface MarkReviewedDialogProps {
  open: boolean;
  name: string;
  /** The agent that reads the file ("Nova"). */
  agentName?: string;
  /** Clears the flag; a rejection's sentence shows inline (see `rejectionText`). Resolving closes the dialog. */
  onConfirm: () => Promise<void>;
  onOpenChange: (open: boolean) => void;
  returnFocus?: RefObject<HTMLElement | null>;
}

export function MarkReviewedDialog({
  open,
  name,
  agentName,
  onConfirm,
  onOpenChange,
  returnFocus,
}: MarkReviewedDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!open) return null;
  const { title, body } = reviewWords(name, agentName);

  const close = () => {
    setError(null);
    onOpenChange(false);
  };
  const run = () => {
    if (pending) return;
    setPending(true);
    setError(null);
    onConfirm().then(
      () => {
        setPending(false);
        onOpenChange(false);
      },
      (err: unknown) => {
        setPending(false);
        setError(rejectionText(err, REVIEW_FAILED));
      },
    );
  };

  return (
    <Dialog open onOpenChange={(o) => !o && !pending && close()}>
      {/* Cancel takes the initialFocus; focus returns to the opener on close. */}
      <DialogContent data-testid="file-review-dialog" initialFocus={cancelRef} finalFocus={returnFocus}>
        <DialogHeader>
          <span
            aria-hidden
            className="mb-1 flex size-10 items-center justify-center rounded-xl border border-amber-200 bg-amber-50 text-amber-800 shadow-xs dark:border-amber-400/25 dark:bg-amber-400/10 dark:text-amber-300"
          >
            <BadgeCheck className="size-5" strokeWidth={1.75} />
          </span>
          <DialogTitle className="break-all">{title}</DialogTitle>
          <DialogDescription>{body}</DialogDescription>
        </DialogHeader>
        <InlineError message={error} testId="file-review-error" />
        <DialogFooter>
          <Button ref={cancelRef} variant="outline" className={TOUCH} disabled={pending} onClick={close}>
            Cancel
          </Button>
          <Button className={TOUCH} disabled={pending} onClick={run} data-testid="file-review-confirm">
            {pending ? <Spinner /> : null}
            Mark as reviewed
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
