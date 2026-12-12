"use client";

import dynamic from "next/dynamic";
import { useState } from "react";
import { skillFileSize } from "@/components/skills/review-file-list";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

/**
 * 07.27 (D-14; UI-SPEC § 7 "Update diff"): what a drafted update changes against the version it starts from, opened
 * from the card's Show changes. A compact list of the changed files and the chosen file's diff, labelled
 * "{current}" / "This draft", through the 07.2 `MemoryDiff` (lazy). Presentational: the caller (plan 34) loads the
 * draft's files. `sm:max-w-3xl`, full screen below 768.
 */

const MemoryDiff = dynamic(() => import("@/components/memory/memory-diff"), {
  ssr: false,
  loading: () => (
    <div aria-busy className="grid gap-2 p-4">
      {["w-3/4", "w-1/2", "w-5/6", "w-2/3"].map((w) => (
        <Skeleton key={w} className={cn("h-3.5 motion-reduce:animate-none", w)} />
      ))}
    </div>
  ),
});

export interface SkillDraftDiffFile {
  path: string;
  /** The text in the current version; null when the draft adds the file (or it is binary). */
  before: string | null;
  /** The text in the draft; null when the draft deletes the file (or it is binary). */
  after: string | null;
  binary?: boolean;
  bytesBefore?: number;
  bytesAfter?: number;
}

const letterOf = (f: SkillDraftDiffFile) =>
  f.binary
    ? { letter: "M", word: "changed" }
    : f.before === null
      ? { letter: "A", word: "added" }
      : f.after === null
        ? { letter: "D", word: "deleted" }
        : { letter: "M", word: "changed" };

export function SkillDraftDiffDialog({
  open,
  onOpenChange,
  currentVersion,
  files,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  currentVersion: string;
  files: readonly SkillDraftDiffFile[];
}) {
  const [chosen, setChosen] = useState<string | null>(null);
  const current = files.find((f) => f.path === chosen) ?? files[0] ?? null;
  const size = (bytes: number | undefined) => (bytes === undefined ? "none" : skillFileSize(bytes));
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid="skill-card-diff-dialog"
        className="gap-4 sm:h-[min(88dvh,46rem)] sm:max-w-3xl max-md:inset-0! max-md:h-dvh max-md:max-h-dvh max-md:max-w-none max-md:translate-none! max-md:rounded-none! max-md:border-0"
      >
        <DialogHeader>
          <DialogTitle>Changes from {currentVersion}</DialogTitle>
          <DialogDescription>
            {files.length} {files.length === 1 ? "file changed" : "files changed"}
          </DialogDescription>
        </DialogHeader>
        {files.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">These versions are the same.</p>
        ) : (
          <>
            <ul aria-label="Changed files" className="flex flex-wrap gap-1.5">
              {files.map((f) => {
                const { letter, word } = letterOf(f);
                const selected = current?.path === f.path;
                return (
                  <li key={f.path} className="min-w-0 max-w-full">
                    <button
                      type="button"
                      aria-pressed={selected}
                      onClick={() => setChosen(f.path)}
                      className={cn(
                        "inline-flex h-7 max-w-full items-center gap-1.5 rounded-md border px-2 font-mono text-[12px] outline-none transition-colors hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/40 max-lg:h-11",
                        selected && "border-primary/50 bg-accent",
                      )}
                    >
                      <span aria-hidden className="font-semibold text-muted-foreground">
                        {letter}
                      </span>
                      <span className="sr-only">{`${word}: `}</span>
                      <span className="truncate">{f.path}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
            {current ? (
              current.binary ? (
                <p className="rounded-lg border px-3 py-2.5 text-[13px] text-muted-foreground">
                  Binary file · {size(current.bytesBefore)} → {size(current.bytesAfter)}
                </p>
              ) : (
                <div className="min-h-0 min-w-0 flex-1 overflow-auto rounded-lg border">
                  <MemoryDiff
                    key={current.path}
                    before={{ label: currentVersion, doc: current.before ?? "" }}
                    after={{ label: "This draft", doc: current.after ?? "" }}
                    label={`Changes in ${current.path} from ${currentVersion} to this draft`}
                  />
                </div>
              )
            ) : null}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
