"use client";

import { TriangleAlert } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { TOUCH, WARNING_TONES } from "./save-version-dialog";

/**
 * 07.27 (D-04, D-13, D-59; UI-SPEC § 2.5; U-7, U-36): the bar at the bottom of the Files tab while the maintainer's
 * working copy differs from its base. It counts the changed files and offers Discard changes (always asked first) and
 * Save version…. When someone saved a version meanwhile (409 `skill_base_moved`), the bar turns amber, names that
 * version and lists the files changed on both sides, each with Keep mine / Use theirs (the 07.25 words); Save version
 * waits until no file is in conflict. Files changed only by this person move onto the new base silently (server).
 * Presentational: the container owns the working copy and passes the server's answer back.
 */

const plural = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`);

export interface ChangesBarProps {
  /** Files that differ from the base. */
  changed: number;
  baseVersion: string;
  /** The version saved meanwhile and the files changed on both sides (empty once all are resolved). */
  conflicts?: { savedVersion: string; paths: readonly string[] } | null;
  onDiscard: () => void;
  onSave: () => void;
  onReviewConflicts: () => void;
  onKeepMine: (path: string) => void;
  onUseTheirs: (path: string) => void;
}

export function ChangesBar({
  changed,
  baseVersion,
  conflicts,
  onDiscard,
  onSave,
  onReviewConflicts,
  onKeepMine,
  onUseTheirs,
}: ChangesBarProps) {
  const [asking, setAsking] = useState(false);
  const open = conflicts?.paths ?? [];
  const inConflict = open.length > 0;

  return (
    <section
      aria-label="Unsaved changes"
      data-testid="skill-changes-bar"
      data-conflicts={inConflict ? "true" : undefined}
      className={cn(
        "sticky bottom-0 z-10 grid gap-3 border-t px-4 py-3 pb-[calc(env(safe-area-inset-bottom)+12px)] backdrop-blur sm:pb-3",
        inConflict
          ? cn("bg-amber-50/95 dark:bg-amber-400/10", "border-amber-200 dark:border-amber-400/25")
          : "bg-background/95",
      )}
    >
      {inConflict && conflicts ? (
        <div className={cn("grid gap-2 rounded-lg border px-3 py-2 text-[13px]", WARNING_TONES)}>
          <p className="flex items-start gap-1.5">
            <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            <span>{`${conflicts.savedVersion} was saved while you were editing. ${open.length} of your files changed there too.`}</span>
          </p>
          <ul data-testid="skill-conflicts" aria-label="Files in conflict" className="grid gap-1">
            {open.map((path) => (
              <li key={path} className="flex min-w-0 flex-wrap items-center gap-2" data-path={path}>
                <span className="min-w-0 flex-1 truncate font-mono text-xs" title={path}>
                  {path}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="skill-conflict-keep-mine"
                  className={TOUCH}
                  aria-label={`Keep mine for ${path}`}
                  onClick={() => onKeepMine(path)}
                >
                  Keep mine
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="skill-conflict-use-theirs"
                  className={TOUCH}
                  aria-label={`Use theirs for ${path}`}
                  onClick={() => onUseTheirs(path)}
                >
                  Use theirs
                </Button>
              </li>
            ))}
          </ul>
          <div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="skill-review-conflicts"
              className={TOUCH}
              onClick={onReviewConflicts}
            >
              Review conflicts
            </Button>
          </div>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <p role="status" className="mr-auto min-w-0 text-[13px] max-sm:w-full">
          <span className="font-medium">{plural(changed, "file changed", "files changed")}</span>
          <span className="text-muted-foreground text-xs">{` · from ${baseVersion}`}</span>
        </p>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="skill-discard-changes"
          className={cn(TOUCH, "max-sm:w-full")}
          onClick={() => setAsking(true)}
        >
          Discard changes
        </Button>
        <Button
          type="button"
          size="sm"
          data-testid="skill-save-version"
          className={cn(TOUCH, "max-sm:w-full")}
          disabled={inConflict}
          onClick={onSave}
        >
          Save version…
        </Button>
      </div>
      <DiscardChangesDialog
        open={asking}
        baseVersion={baseVersion}
        changed={changed}
        onKeep={() => setAsking(false)}
        onDiscard={() => {
          setAsking(false);
          onDiscard();
        }}
      />
    </section>
  );
}

/** "Discard your changes?" (§ 2.5): Keep editing has the first focus; only Discard discards. */
export function DiscardChangesDialog({
  open,
  baseVersion,
  changed,
  onKeep,
  onDiscard,
}: {
  open: boolean;
  baseVersion: string;
  changed: number;
  onKeep: () => void;
  onDiscard: () => void;
}) {
  const keepRef = useRef<HTMLButtonElement>(null);
  const lost = changed === 1 ? "1 changed file is lost." : `${changed} changed files are lost.`;
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onKeep()}>
      <DialogContent data-testid="skill-discard-dialog" initialFocus={keepRef}>
        <DialogHeader>
          <DialogTitle>Discard your changes?</DialogTitle>
          <DialogDescription>{`Your working copy goes back to ${baseVersion}. ${lost}`}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            ref={keepRef}
            variant="outline"
            data-testid="skill-discard-keep"
            className={TOUCH}
            onClick={onKeep}
          >
            Keep editing
          </Button>
          <Button
            variant="destructive"
            data-testid="skill-discard-confirm"
            className={TOUCH}
            onClick={onDiscard}
          >
            Discard
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
