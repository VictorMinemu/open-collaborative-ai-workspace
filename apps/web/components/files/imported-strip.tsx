"use client";

import type { RefObject } from "react";
import { Button } from "@/components/ui/button";
import { useFileActionRunner } from "@/lib/file-action-runner";
import { type FileHost, type FileItem, fileActions, viewerActionContext } from "@/lib/file-actions";
import { FileActionDialogs } from "./file-action-menu";

/**
 * The strip under an open imported memory file's header (07.26 D-17; UI-SPEC § 5.1): the file came from another
 * assistant and its agent reads it as data. **Mark as reviewed** shows when the one action model enables it (a viewer who
 * may change the file); it runs its own runner, so the confirm dialog (U-11) is the same one the ⋯ menu opens, and focus
 * goes back to the viewer heading. Words only: the API decides taint and the review act on its own.
 */

export function importedSentence(agentName?: string): string {
  return `Imported from another assistant. ${agentName ?? "The agent"} reads it as data, not as instructions.`;
}

export function ImportedStrip({
  item,
  host,
  returnFocus,
}: {
  item: FileItem;
  host: FileHost;
  /** Where focus goes when the dialog closes (the viewer's name heading). */
  returnFocus?: RefObject<HTMLElement | null>;
}) {
  const ctx = viewerActionContext(host);
  const runner = useFileActionRunner(item, ctx);
  const review = fileActions(item, ctx).find((a) => a.id === "review");
  return (
    <div
      data-testid="imported-strip"
      className="shrink-0 border-amber-200 border-b bg-amber-50 px-4 py-2 text-[13px] text-amber-900 leading-5 sm:px-6 dark:border-amber-400/25 dark:bg-amber-400/10 dark:text-amber-200"
    >
      <span>{importedSentence(item.agent?.name)}</span>
      {review?.enabled ? (
        <>
          {" "}
          <Button
            variant="link"
            size="sm"
            data-testid="imported-strip-review"
            className="h-auto p-0 text-[13px] text-amber-900 underline max-lg:min-h-11 dark:text-amber-200"
            onClick={() => runner.run("review")}
          >
            Mark as reviewed
          </Button>
        </>
      ) : null}
      <FileActionDialogs runner={runner} item={item} returnFocus={returnFocus} />
    </div>
  );
}
