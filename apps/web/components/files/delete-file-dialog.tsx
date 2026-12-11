"use client";

import { Trash2 } from "lucide-react";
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
 * Delete a file (07.25-12, D-22, UI-SPEC § 11.9): it always confirms. Cancel has the first focus, the destructive
 * confirm is the only way to `onConfirm`, focus goes back to the opener (`returnFocus`) when the dialog closes, and a
 * refusal shows inline with the dialog left open. Memory and the sandbox keep the words their own dialogs say today.
 */

export type DeleteRoot = "memory" | "sandbox" | "saved";

export interface DeleteWordsInput {
  root: DeleteRoot;
  name: string;
  /** Memory: the file's path in its scope. */
  path?: string;
  /** Memory: the scope's label ("Ventas", "Personal"). */
  scopeLabel?: string;
  /** Sandbox: the bot whose sandbox holds the file. */
  agentName?: string;
}

export function deleteWords({ root, name, path, scopeLabel, agentName }: DeleteWordsInput): {
  title: string;
  body: string;
  confirm: string;
} {
  switch (root) {
    case "memory":
      return {
        title: `Delete ${path ?? name}?`,
        body: `Everyone with access to ${scopeLabel ?? "this"} memory loses this file, bots included.`,
        confirm: "Delete file",
      };
    case "sandbox":
      return {
        title: `Delete ${name}?`,
        body: `It's removed from ${agentName ?? "the agent"}'s sandbox. This can't be undone.`,
        confirm: "Delete",
      };
    case "saved":
      return {
        title: `Delete “${name}”?`,
        body: "It's removed from your saved files. The message it came from keeps its copy. This can't be undone.",
        confirm: "Delete",
      };
  }
}

export interface DeleteFileDialogProps extends DeleteWordsInput {
  open: boolean;
  /** Deletes; a rejection's sentence shows inline (see `rejectionText`). Resolving closes the dialog. */
  onConfirm: () => Promise<void>;
  onOpenChange: (open: boolean) => void;
  returnFocus?: RefObject<HTMLElement | null>;
}

export function DeleteFileDialog({
  open,
  onConfirm,
  onOpenChange,
  returnFocus,
  ...words
}: DeleteFileDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!open) return null;
  const { title, body, confirm } = deleteWords(words);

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
        setError(rejectionText(err, "Couldn't delete it. Try again."));
      },
    );
  };

  return (
    <Dialog open onOpenChange={(o) => !o && !pending && close()}>
      {/* Cancel takes the initialFocus (never the destructive button); focus returns to the opener on close. */}
      <DialogContent data-testid="file-delete-dialog" initialFocus={cancelRef} finalFocus={returnFocus}>
        <DialogHeader>
          <span
            aria-hidden
            className="mb-1 flex size-10 items-center justify-center rounded-xl border border-destructive/25 bg-destructive/10 text-destructive shadow-xs"
          >
            <Trash2 className="size-5" strokeWidth={1.75} />
          </span>
          <DialogTitle className="break-all">{title}</DialogTitle>
          <DialogDescription>{body}</DialogDescription>
        </DialogHeader>
        <InlineError message={error} testId="file-delete-error" />
        <DialogFooter>
          <Button ref={cancelRef} variant="outline" className={TOUCH} disabled={pending} onClick={close}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            className={TOUCH}
            disabled={pending}
            onClick={run}
            data-testid="file-delete-confirm"
          >
            {pending ? <Spinner /> : null}
            {confirm}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
