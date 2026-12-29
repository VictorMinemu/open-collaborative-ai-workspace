"use client";
import { RefreshCw } from "lucide-react";
import { useId, useRef } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";

export function ReindexDialog({
  total,
  reason,
  pending,
  onReindex,
}: {
  total: number;
  reason?: string;
  pending: boolean;
  onReindex: () => void;
}) {
  const descriptionId = useId();
  const disabled = !!reason || pending;
  const keep = useRef<HTMLButtonElement>(null);
  return (
    <Dialog>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 basis-56">
          <h2 className="font-medium text-sm">Reindex</h2>
          <p className="text-muted-foreground text-xs">
            Builds the meaning index again for everything. Use it after changing the model.
          </p>
          {reason ? (
            <p id={descriptionId} className="mt-1 text-muted-foreground text-xs">
              {reason}
            </p>
          ) : null}
        </div>
        <DialogTrigger
          disabled={disabled}
          render={
            <Button
              variant="outline"
              size="sm"
              className="max-lg:min-h-11"
              disabled={disabled}
              aria-describedby={reason ? descriptionId : undefined}
              data-testid="search-reindex"
            >
              <RefreshCw aria-hidden />
              Reindex…
            </Button>
          }
        />
      </div>
      <DialogContent initialFocus={keep} data-testid="search-reindex-dialog" className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Reindex meaning search?</DialogTitle>
          <DialogDescription>
            Tandem builds the meaning index again for {total.toLocaleString("en")} messages, cards, files and
            memory files. Search keeps working by words and with the current index until it finishes. On a
            large workspace this can take hours.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose
            render={
              <Button ref={keep} variant="outline" className="max-lg:min-h-11">
                Keep current index
              </Button>
            }
          />
          <DialogClose
            disabled={disabled}
            render={
              <Button
                data-testid="search-reindex-confirm"
                className="max-lg:min-h-11"
                disabled={disabled}
                onClick={onReindex}
              >
                Reindex
              </Button>
            }
          />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
