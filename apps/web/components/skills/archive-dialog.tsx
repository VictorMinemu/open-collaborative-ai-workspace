"use client";

import { type ReactNode, useRef } from "react";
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
import { cn } from "@/lib/utils";
import { TOUCH } from "./save-version-dialog";

/**
 * 07.27 (D-09; UI-SPEC § 2.8): Archive a skill. It stops loading everywhere and leaves Explore; the sentence says how
 * many people and bots have it installed (S3) and that it can be restored. Presentational: the container archives,
 * toasts and moves focus.
 */

const plural = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`);

/** The § 2.8 body: who it changes things for, then that it can be restored. */
export function archiveBody(people: number, bots: number): string {
  const lead = "It stops loading everywhere and leaves Explore.";
  if (people === 0 && bots === 0) return `${lead} You can restore it.`;
  return `${lead} ${plural(people, "person", "people")} and ${plural(bots, "bot", "bots")} have it installed; their installs show Archived. You can restore it.`;
}

/**
 * The confirm shape every skill dialog of this kind shares (the 07.26 `MarkReviewedDialog`): title and one body
 * sentence, an optional inline error, Cancel with the first focus, and the act. Only the act calls `onConfirm`; while
 * `pending` nothing closes it.
 */
export function SkillConfirmDialog({
  open,
  testId,
  confirmTestId,
  cancelTestId,
  title,
  body,
  icon,
  confirmLabel,
  confirmVariant = "default",
  pending = false,
  error,
  onConfirm,
  onOpenChange,
}: {
  open: boolean;
  testId: string;
  confirmTestId: string;
  cancelTestId?: string;
  title: string;
  body: ReactNode;
  icon?: ReactNode;
  confirmLabel: string;
  confirmVariant?: "default" | "destructive";
  pending?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onOpenChange: (open: boolean) => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  if (!open) return null;
  return (
    <Dialog open onOpenChange={(o) => !o && !pending && onOpenChange(false)}>
      <DialogContent data-testid={testId} initialFocus={cancelRef}>
        <DialogHeader>
          {icon}
          <DialogTitle className="break-words">{title}</DialogTitle>
          <DialogDescription>{body}</DialogDescription>
        </DialogHeader>
        {error ? (
          <p
            role="alert"
            className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-destructive text-sm"
          >
            {error}
          </p>
        ) : null}
        <DialogFooter>
          <Button
            ref={cancelRef}
            type="button"
            variant="outline"
            data-testid={cancelTestId}
            className={TOUCH}
            disabled={pending}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant={confirmVariant}
            data-testid={confirmTestId}
            className={cn(TOUCH)}
            disabled={pending}
            onClick={() => {
              if (!pending) onConfirm();
            }}
          >
            {pending ? <Spinner /> : null}
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function ArchiveDialog({
  open,
  title,
  people,
  bots,
  pending,
  error,
  onConfirm,
  onOpenChange,
}: {
  open: boolean;
  title: string;
  /** People who have it installed (themselves or through a rule). */
  people: number;
  /** Bots it is installed on. */
  bots: number;
  pending?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <SkillConfirmDialog
      open={open}
      testId="skill-archive-dialog"
      confirmTestId="skill-archive-confirm"
      title={`Archive “${title}”?`}
      body={archiveBody(people, bots)}
      confirmLabel="Archive"
      pending={pending ?? false}
      error={error ?? null}
      onConfirm={onConfirm}
      onOpenChange={onOpenChange}
    />
  );
}
