"use client";

import { type RefObject, useEffect } from "react";
import type { AttachmentQueue, QueueItem } from "@/components/chat/attachments/attachment-tray";
import { DictationBar, DictationButton } from "@/components/dictation/dictation-controls";
import { buttonVariants } from "@/components/ui/button";
import type { Dictation } from "@/lib/use-dictation";
import { cn } from "@/lib/utils";

export const PROMPT_LABEL = "What are we working on?";
export const PROMPT_PLACEHOLDER = "Describe the task, e.g. Write the landing page for the spring campaign";
export const PROMPT_HINT = "Enter to start · Shift + Enter for a new line";

/** The composer's icon-button look, shared by the microphone and the paperclip (44 px on phones through the inset). */
const ICON_CLASSES = cn(
  buttonVariants({ variant: "ghost", size: "icon" }),
  "relative rounded-full text-muted-foreground hover:text-foreground disabled:opacity-45 max-md:size-11 max-md:after:absolute max-md:after:-inset-1",
);

/** Desktop: grows with the text between 120 and 320 px. A phone sheet sizes it through flex instead. */
const MIN_DESKTOP = 120;
const MAX_DESKTOP = 320;

/**
 * The first prompt of New session (07.22 D-10, UI-SPEC § 1.3, P1): the composer's card, one large textarea named by the
 * dialog's question, dictation as in every composer and the keyboard hint. Typing is the first act, so the dialog
 * focuses it on open. The dialog's form owns the keys (Enter starts, Shift + Enter breaks the line, dictation owns
 * Enter while it records).
 */
export function PromptBox({
  value,
  onChange,
  textareaRef,
  dictation,
}: {
  value: string;
  onChange: (value: string) => void;
  textareaRef?: RefObject<HTMLTextAreaElement | null> | undefined;
  dictation: Dictation;
  /** Attachments for the organization (`useAttachmentsConfig`): null hides the paperclip. */
  attach: { max: number } | null;
  /** The files waiting for Start, held in this browser until then. */
  tray: AttachmentQueue;
  /** Why the chosen device or model refuses a file right now, else null. */
  refusalOf: (item: QueueItem) => string | null;
  onAddFiles: (files: File[]) => void;
}) {
  // Grow with the text on a desktop (the phone sheet gives it the free height instead).
  useEffect(() => {
    const el = textareaRef?.current;
    if (!el || typeof window === "undefined") return;
    if (!window.matchMedia("(min-width: 640px)").matches) {
      el.style.height = "";
      return;
    }
    el.style.height = "auto";
    el.style.height = `${Math.min(MAX_DESKTOP, Math.max(MIN_DESKTOP, el.scrollHeight))}px`;
  });

  return (
    <div className="relative flex min-h-0 flex-col rounded-[22px] border bg-card shadow-[0_1px_2px_rgb(0_0_0/0.04),0_8px_24px_-12px_rgb(0_0_0/0.12)] transition-[border-color,box-shadow,background-color] focus-within:border-ring/50 max-sm:flex-1 dark:shadow-none">
      <DictationBar dictation={dictation} />
      <textarea
        ref={textareaRef}
        id="first-prompt"
        data-testid="first-prompt"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={PROMPT_PLACEHOLDER}
        aria-label={PROMPT_LABEL}
        aria-describedby="first-prompt-hint"
        className="block min-h-40 w-full flex-1 resize-none bg-transparent px-4 pt-3.5 pb-1 text-base outline-none placeholder:text-muted-foreground/70 sm:min-h-[120px] sm:max-h-[320px] sm:flex-none md:text-[14px]"
      />
      <div className="flex items-center gap-1.5 px-2 pb-2">
        <DictationButton dictation={dictation} testId="first-prompt-dictate" className={ICON_CLASSES} />
        <p
          id="first-prompt-hint"
          className="ml-auto min-w-0 truncate pr-2 text-[12px] text-muted-foreground max-md:sr-only"
        >
          {PROMPT_HINT}
        </p>
      </div>
    </div>
  );
}
