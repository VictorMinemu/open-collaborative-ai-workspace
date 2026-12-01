"use client";

import type { WorkSession } from "@ocw/contracts";
import { Archive } from "lucide-react";
import { type Ref, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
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
import { useArchiveSession } from "@/lib/workzone-queries";
import { ARCHIVE_COPY } from "./model";

/**
 * Archive asks first (07.13.1.1.2 review WR-05): archiving stops the running turn, cancels every queued prompt and
 * makes the session read-only for good (ADR-0049 § 2), and the shared menu offers it on every row and in the header.
 * One small confirm for both; focus starts on Cancel; the API decides again and its refusal shows here as worded.
 */

export const ARCHIVE_CONFIRM_COPY = {
  title: "Archive this session?",
  body: (title: string) =>
    `Archiving “${title}” stops any running turn and cancels its queued prompts. This can't be undone.`,
  cancel: "Cancel",
} as const;

/** Cancel, then the destructive Archive session; both 44 px below 768 px (pure, so it is unit-tested). */
export function ArchiveConfirmFooter({
  pending,
  onCancel,
  onConfirm,
  cancelRef,
}: {
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  cancelRef?: Ref<HTMLButtonElement>;
}) {
  return (
    <DialogFooter>
      <Button ref={cancelRef} variant="outline" className="max-md:h-11" disabled={pending} onClick={onCancel}>
        {ARCHIVE_CONFIRM_COPY.cancel}
      </Button>
      <Button
        variant="destructive"
        className="max-md:h-11"
        disabled={pending}
        data-testid="archive-session-submit"
        onClick={onConfirm}
      >
        {pending ? <Spinner /> : <Archive />}
        {ARCHIVE_COPY.menuItem}
      </Button>
    </DialogFooter>
  );
}

export function ArchiveSessionDialog({
  session,
  open,
  onOpenChange,
  onArchived,
}: {
  session: Pick<WorkSession, "id" | "title">;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onArchived?: () => void;
}) {
  const archive = useArchiveSession(session.id);
  const [error, setError] = useState<string | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset only on open
  useEffect(() => {
    if (!open) return;
    setError(null);
    archive.reset();
  }, [open]);
  const confirm = () =>
    archive.mutate(undefined, {
      onSuccess: () => {
        onOpenChange(false);
        toast.success(ARCHIVE_COPY.done);
        onArchived?.();
      },
      onError: (err) => setError(errorMessage(err)),
    });
  return (
    <Dialog open={open} onOpenChange={(o) => !archive.isPending && onOpenChange(o)}>
      <DialogContent data-testid="archive-session" initialFocus={cancelRef}>
        <DialogHeader>
          <DialogTitle>{ARCHIVE_CONFIRM_COPY.title}</DialogTitle>
          <DialogDescription>{ARCHIVE_CONFIRM_COPY.body(session.title)}</DialogDescription>
        </DialogHeader>
        {error ? (
          <p
            role="alert"
            className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-destructive text-sm"
          >
            {error}
          </p>
        ) : null}
        <ArchiveConfirmFooter
          pending={archive.isPending}
          cancelRef={cancelRef}
          onCancel={() => onOpenChange(false)}
          onConfirm={confirm}
        />
      </DialogContent>
    </Dialog>
  );
}
