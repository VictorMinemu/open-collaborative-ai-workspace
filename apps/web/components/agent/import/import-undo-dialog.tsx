"use client";

import type { ImportSource } from "@ocw/contracts";
import { RotateCcw, Undo2 } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { toast } from "sonner";
import { InlineError } from "@/components/files/dialog-shared";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { isApiError } from "@/lib/api";
import { IMPORT_SENTENCES } from "@/lib/import-model";
import { useUndoImport, useUndoPreview } from "@/lib/import-queries";

const TOUCH = "max-lg:h-11";

/** An undo's failure as § 4.13's sentence. */
export function undoErrorSentence(err: unknown): string {
  if (isApiError(err)) {
    if (err.isNetwork) return IMPORT_SENTENCES.offline;
    if (err.code === "import_expired") return IMPORT_SENTENCES.cantUndo;
  }
  return IMPORT_SENTENCES.undoFailed;
}

/**
 * Undo import (07.26 D-19, UI-SPEC § 4.13): it always asks. Opening it reads which of the import's files the person has
 * edited since (those stay, listed by their memory path) and how many it deletes; Cancel has the first focus, the
 * destructive Undo import is the only way on. The import chat and the profile stay as they are.
 */
export function ImportUndoDialog({
  open,
  importId,
  source,
  agentId,
  onOpenChange,
  onUndone,
}: {
  open: boolean;
  importId: string;
  source: ImportSource;
  agentId: string;
  onOpenChange: (open: boolean) => void;
  onUndone?: (deleted: number, kept: number) => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const preview = useUndoPreview(importId, open);
  const undo = useUndoImport(agentId);
  const [error, setError] = useState<string | null>(null);
  if (!open) return null;
  const pending = undo.isPending;

  const close = () => {
    setError(null);
    onOpenChange(false);
  };
  const run = () => {
    if (pending || !preview.data) return;
    setError(null);
    undo.mutate(importId, {
      onSuccess: (answer) => {
        toast.success(IMPORT_SENTENCES.undone(answer.deletable, answer.kept.length));
        onUndone?.(answer.deletable, answer.kept.length);
        close();
      },
      onError: (err) => setError(undoErrorSentence(err)),
    });
  };

  const data = preview.data;
  let body: ReactNode;
  if (preview.isError) {
    body = (
      <div role="alert" className="flex flex-wrap items-center gap-2 text-[13px] text-destructive">
        {IMPORT_SENTENCES.undoCheckFailed}
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={TOUCH}
          onClick={() => void preview.refetch()}
        >
          <RotateCcw aria-hidden />
          {IMPORT_SENTENCES.tryAgain}
        </Button>
      </div>
    );
  } else if (!data) {
    body = (
      <div aria-busy className="grid gap-2" data-testid="import-undo-loading">
        <Skeleton className="h-4 w-4/5" />
        <Skeleton className="h-4 w-3/5" />
      </div>
    );
  } else {
    body = (
      <div className="grid gap-2 text-[13px] text-muted-foreground">
        <DialogDescription className="text-[13px]">
          {IMPORT_SENTENCES.undoDeletes(data.deletable)}
        </DialogDescription>
        {data.kept.length > 0 ? (
          <>
            <p>{IMPORT_SENTENCES.undoKept(data.kept.length)}</p>
            <ul
              data-testid="import-undo-kept"
              className="scrollbar-thin max-h-40 overflow-y-auto rounded-lg border px-3 py-2 font-mono text-[12px] text-foreground"
            >
              {data.kept.map((k) => (
                <li key={k.path} className="truncate" title={k.path}>
                  {k.path}
                </li>
              ))}
            </ul>
          </>
        ) : null}
        <p className="text-[12px]">{IMPORT_SENTENCES.undoStays}</p>
      </div>
    );
  }

  return (
    <Dialog open onOpenChange={(o) => !o && !pending && close()}>
      <DialogContent data-testid="import-undo-dialog" initialFocus={cancelRef}>
        <DialogHeader>
          <span
            aria-hidden
            className="mb-1 flex size-10 items-center justify-center rounded-xl border border-destructive/25 bg-destructive/10 text-destructive shadow-xs"
          >
            <Undo2 className="size-5" strokeWidth={1.75} />
          </span>
          <DialogTitle>{IMPORT_SENTENCES.undoTitle(source)}</DialogTitle>
        </DialogHeader>
        {body}
        <InlineError message={error} testId="import-undo-error" />
        <DialogFooter>
          <Button ref={cancelRef} variant="outline" className={TOUCH} disabled={pending} onClick={close}>
            {IMPORT_SENTENCES.cancel}
          </Button>
          <Button
            variant="destructive"
            data-testid="import-undo-confirm"
            className={TOUCH}
            disabled={pending || !data}
            onClick={run}
          >
            {pending ? <Spinner /> : null}
            {pending ? IMPORT_SENTENCES.undoing : IMPORT_SENTENCES.undo}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
