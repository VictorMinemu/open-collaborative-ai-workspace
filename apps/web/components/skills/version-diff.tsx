"use client";

import type { SkillDiffView } from "@ocw/contracts";
import { X } from "lucide-react";
import { useState } from "react";
import { formatBytes } from "@/components/chat/attachments/files";
import { MemoryDiff } from "@/components/memory/memory-diff";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * The diff between two versions (07.27 CD-13; UI-SPEC § 2.6): the summary, the changed files with a status letter
 * (and its word for screen readers), and the chosen file: text through `MemoryDiff` (side by side when it fits,
 * unified below 768), binaries as their sizes. `MemoryDiff` loads CodeMirror: the page loads the Versions tab (and so
 * this file) through `next/dynamic`, as the editor does (`text-file-editor.tsx`).
 */

export const VERSION_DIFF_COPY = {
  summary: (n: number, a: number, d: number) =>
    `${n === 1 ? "1 file changed" : `${n} files changed`} · ${a} added · ${d} removed`,
  same: "These versions are the same.",
  close: "Close comparison",
  files: "Changed files",
  label: (path: string, from: string, to: string) => `Changes in ${path} from ${from} to ${to}`,
  binary: (before: string, after: string) => `Binary file · ${before} → ${after}`,
  status: {
    added: { letter: "A", word: "added" },
    modified: { letter: "M", word: "changed" },
    removed: { letter: "D", word: "removed" },
  },
} as const;

export interface VersionDiffProps {
  diff: SkillDiffView;
  /** The file shown first (default: the first file). */
  selectedPath?: string;
  onClose: () => void;
}

const size = (bytes: number | undefined) => (bytes === undefined ? "—" : formatBytes(bytes));

export function VersionDiff({ diff, selectedPath, onClose }: VersionDiffProps) {
  const [picked, setPicked] = useState<string | null>(selectedPath ?? null);
  const file = diff.files.find((f) => f.path === picked) ?? diff.files[0] ?? null;
  const from = diff.from.version;
  const to = diff.to.version;
  const changed = diff.added + diff.modified + diff.removed;

  return (
    <section
      data-testid="skill-diff"
      aria-label={`${from} → ${to}`}
      className="grid gap-3 rounded-xl border bg-card p-3"
    >
      <div className="flex items-center gap-2">
        <p role="status" className="min-w-0 flex-1 font-medium text-[13px]">
          {diff.files.length === 0
            ? VERSION_DIFF_COPY.same
            : VERSION_DIFF_COPY.summary(changed, diff.added, diff.removed)}
        </p>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={VERSION_DIFF_COPY.close}
          data-testid="skill-diff-close"
          onClick={onClose}
          className="max-lg:size-11"
        >
          <X aria-hidden />
        </Button>
      </div>
      {file ? (
        <div className="flex min-w-0 flex-col gap-3 md:flex-row">
          <ul aria-label={VERSION_DIFF_COPY.files} className="grid shrink-0 content-start gap-px md:w-64">
            {diff.files.map((f) => {
              const status = VERSION_DIFF_COPY.status[f.status];
              const current = f.path === file.path;
              return (
                <li key={f.path}>
                  <button
                    type="button"
                    data-testid="skill-diff-file"
                    data-path={f.path}
                    aria-current={current ? "true" : undefined}
                    onClick={() => setPicked(f.path)}
                    className={cn(
                      "flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-[13px] outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40 max-lg:min-h-11",
                      current ? "bg-accent font-medium text-accent-foreground" : "lg:hover:bg-accent/60",
                    )}
                  >
                    <span aria-hidden className="w-3 shrink-0 font-mono text-muted-foreground text-xs">
                      {status.letter}
                    </span>
                    <span className="sr-only">{status.word}</span>
                    <span className="min-w-0 truncate font-mono text-xs">{f.path}</span>
                  </button>
                </li>
              );
            })}
          </ul>
          <div className="min-w-0 flex-1">
            {file.kind === "binary" ? (
              <p className="text-[13px] text-muted-foreground">
                {VERSION_DIFF_COPY.binary(size(file.bytesBefore), size(file.bytesAfter))}
              </p>
            ) : (
              <MemoryDiff
                before={{ label: from, doc: file.before ?? "" }}
                after={{ label: to, doc: file.after ?? "" }}
                label={VERSION_DIFF_COPY.label(file.path, from, to)}
                layout="auto"
              />
            )}
          </div>
        </div>
      ) : null}
    </section>
  );
}
