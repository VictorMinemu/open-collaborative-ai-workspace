"use client";

import { Folder, FolderPlus } from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { type PreviewInput, previewLine, previewParts } from "./model";

/** How long the text must stay the same before it is announced again (UI-SPEC Accessibility: no per-keystroke chatter). */
const SETTLE_MS = 300;

/**
 * "Creates «Marketing / spring-campaign» on Company server" (D-05, UI-SPEC § 2.3): what Create will make, live as the
 * person types. The visible line follows every keystroke; the screen-reader copy is re-announced once it settles.
 */
export function CreationPreview(props: PreviewInput) {
  const line = previewLine(props);
  const Icon = props.existing === undefined ? FolderPlus : Folder;
  const [announced, setAnnounced] = useState(line);
  useEffect(() => {
    if (line === announced) return;
    const t = setTimeout(() => setAnnounced(line), SETTLE_MS);
    return () => clearTimeout(t);
  }, [line, announced]);

  return (
    <div
      data-testid="new-project-preview"
      aria-live="polite"
      className="flex items-start gap-2 rounded-lg bg-muted/50 px-3 py-2.5 text-[13px] text-muted-foreground leading-snug"
    >
      <Icon aria-hidden className="mt-px size-4 shrink-0" />
      <span aria-hidden className="min-w-0 break-words">
        {previewParts(props).map((part, i) => (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: the parts are a fixed sequence rebuilt on every render
            key={i}
            className={cn(
              part.strong && "font-semibold text-foreground",
              part.muted && "text-muted-foreground/70",
            )}
          >
            {part.text}
          </span>
        ))}
      </span>
      <span className="sr-only">{announced}</span>
    </div>
  );
}
